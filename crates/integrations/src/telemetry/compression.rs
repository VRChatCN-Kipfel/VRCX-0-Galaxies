use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{Arc, Mutex},
};

use flate2::{
    write::{GzEncoder, ZlibEncoder},
    Compression,
};
use reqwest::{
    header::{HeaderMap, HeaderValue, ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH},
    Client, Request, Response, StatusCode, Url,
};

#[derive(Clone, Default)]
pub(super) struct UploadCompression {
    by_url: Arc<Mutex<HashMap<Url, Coding>>>,
}

impl UploadCompression {
    pub(super) async fn execute(
        &self,
        client: &Client,
        mut request: Request,
    ) -> reqwest::Result<Response> {
        let url = request.url().clone();
        let coding = self
            .by_url
            .lock()
            .expect("upload compression cache")
            .get(&url)
            .copied();
        if let Some((coding, body)) = coding.zip(request.body().and_then(|body| body.as_bytes())) {
            match coding.encode(body) {
                Ok(compressed) => {
                    *request.body_mut() = Some(compressed.into());
                    request
                        .headers_mut()
                        .insert(CONTENT_ENCODING, HeaderValue::from_static(coding.name()));
                    request.headers_mut().remove(CONTENT_LENGTH);
                }
                Err(_) => tracing::debug!("telemetry request compression failed"),
            }
        }

        let response = client.execute(request).await?;
        // A response advertises the codings accepted by this resource. Do not
        // use a redirect target's advertisement for the original request URL.
        if response.url() == &url
            && (response.headers().contains_key(ACCEPT_ENCODING)
                || response.status() == StatusCode::UNSUPPORTED_MEDIA_TYPE)
        {
            let mut by_url = self.by_url.lock().expect("upload compression cache");
            if let Some(coding) = accepted_coding(response.headers()) {
                by_url.insert(url, coding);
            } else {
                by_url.remove(&url);
            }
        }
        Ok(response)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Coding {
    Zstd,
    Brotli,
    Gzip,
    Deflate,
}

impl Coding {
    const PREFERRED: [Self; 4] = [Self::Zstd, Self::Brotli, Self::Gzip, Self::Deflate];

    fn name(self) -> &'static str {
        match self {
            Self::Zstd => "zstd",
            Self::Brotli => "br",
            Self::Gzip => "gzip",
            Self::Deflate => "deflate",
        }
    }

    fn encode(self, body: &[u8]) -> io::Result<Vec<u8>> {
        match self {
            Self::Zstd => zstd::stream::encode_all(body, 1),
            Self::Brotli => {
                let params = brotli::enc::BrotliEncoderParams {
                    quality: 3,
                    ..Default::default()
                };
                let mut compressed = Vec::new();
                brotli::BrotliCompress(&mut &*body, &mut compressed, &params)?;
                Ok(compressed)
            }
            Self::Gzip => {
                let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
                encoder.write_all(body)?;
                encoder.finish()
            }
            Self::Deflate => {
                let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
                encoder.write_all(body)?;
                encoder.finish()
            }
        }
    }
}

fn accepted_coding(headers: &HeaderMap) -> Option<Coding> {
    let mut explicit = [None; Coding::PREFERRED.len()];
    let mut wildcard = None;
    for token in headers
        .get_all(ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
    {
        let (name, quality) = match token.split_once(';') {
            Some((name, parameter)) => (name.trim(), positive_quality(parameter)),
            None => (token.trim(), true),
        };
        let preference = if name == "*" {
            &mut wildcard
        } else if let Some(index) = Coding::PREFERRED
            .iter()
            .position(|coding| name.eq_ignore_ascii_case(coding.name()))
        {
            &mut explicit[index]
        } else {
            continue;
        };
        // An explicit exclusion wins even if a proxy repeats the field.
        *preference = Some(preference.unwrap_or(true) && quality);
    }
    Coding::PREFERRED
        .into_iter()
        .zip(explicit)
        .find_map(|(coding, acceptable)| {
            acceptable
                .unwrap_or(wildcard.unwrap_or(false))
                .then_some(coding)
        })
}

fn positive_quality(parameter: &str) -> bool {
    parameter.split_once('=').is_some_and(|(key, value)| {
        key.trim().eq_ignore_ascii_case("q")
            && value
                .trim()
                .parse::<f32>()
                .is_ok_and(|quality| quality > 0.0 && quality <= 1.0)
    })
}

#[cfg(test)]
mod tests {
    use std::{io::Read, time::Duration};

    use serde_json::json;
    use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};

    use super::*;
    use crate::telemetry::{
        tests::{read_test_request, test_request_header},
        TelemetryClient,
    };

    #[tokio::test]
    async fn mirrors_send_concurrently_with_independent_codings() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let client = TelemetryClient {
            http: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(4))
                .build()
                .unwrap(),
            endpoint: format!("{base}/main"),
            extra_endpoints: ["zstd", "br", "plain"]
                .map(|path| format!("{base}/{path}"))
                .into(),
            upload_compression: UploadCompression::default(),
        };
        let payload = json!({"appVersion": "2.35.0", "content": "镜像测试"});
        let ok = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

        timeout(Duration::from_secs(3), async {
            for learned in [false, true] {
                let post = tokio::spawn({
                    let client = client.clone();
                    let payload = payload.clone();
                    async move { client.post("/telemetry", &payload).await.unwrap() }
                });
                let (mut main, _) = listener.accept().await.unwrap();
                let (headers, original) = read_test_request(&mut main).await;
                assert!(headers.starts_with("POST /main/telemetry "));
                assert!(test_request_header(&headers, "content-encoding").is_none());
                main.write_all(ok).await.unwrap();
                post.await.unwrap();

                let mut mirrors = Vec::new();
                for _ in 0..3 {
                    let (mut mirror, _) = listener.accept().await.unwrap();
                    let (headers, body) = read_test_request(&mut mirror).await;
                    let target = headers.split_ascii_whitespace().nth(1).unwrap();
                    let coding = match target {
                        "/zstd/telemetry" => Some(Coding::Zstd),
                        "/br/telemetry" => Some(Coding::Brotli),
                        "/plain/telemetry" => None,
                        _ => panic!("unexpected mirror target: {target}"),
                    };
                    assert!(!mirrors.iter().any(|(seen, _)| *seen == coding));
                    let expected = if learned { coding } else { None };
                    assert_eq!(test_request_header(&headers, "content-encoding"), expected.map(Coding::name));
                    let decoded = match expected {
                        Some(Coding::Zstd) => zstd::stream::decode_all(body.as_slice()).unwrap(),
                        Some(Coding::Brotli) => {
                            let mut decoded = Vec::new();
                            brotli::BrotliDecompress(&mut body.as_slice(), &mut decoded).unwrap();
                            decoded
                        }
                        _ => body,
                    };
                    assert_eq!(decoded, original);
                    mirrors.push((coding, mirror));
                }

                // Hold every response until all requests arrive. A sequential
                // implementation would wait for the first response and time out.
                for (coding, mut mirror) in mirrors {
                    if let Some(coding) = coding {
                        mirror.write_all(format!("HTTP/1.1 200 OK\r\nAccept-Encoding: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", coding.name()).as_bytes()).await.unwrap();
                    } else {
                        mirror.write_all(ok).await.unwrap();
                    }
                }

                if !learned {
                    // The mirror requests run in a detached task. Wait until
                    // both advertisements have been processed before round two.
                    while client.upload_compression.by_url.lock().unwrap().len() != 2 {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                }
            }
        }).await.expect("all mirrors should send without waiting for one another's response");
    }

    #[test]
    fn chooses_the_modernest_accepted_coding() {
        for (value, expected) in [
            ("gzip, deflate, BR, zstd;q=0.1", Some(Coding::Zstd)),
            ("gzip, deflate, br, zstd;q=0", Some(Coding::Brotli)),
            ("deflate, gzip", Some(Coding::Gzip)),
            ("deflate", Some(Coding::Deflate)),
            ("*, zstd;q=0, br;q=0", Some(Coding::Gzip)),
            ("identity, unknown, gzip;q=0, *;q=0", None),
            ("", None),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(ACCEPT_ENCODING, HeaderValue::from_static(value));
            assert_eq!(accepted_coding(&headers), expected, "{value}");
        }
        let mut headers = HeaderMap::new();
        headers.append(ACCEPT_ENCODING, HeaderValue::from_static("gzip, zstd"));
        headers.append(ACCEPT_ENCODING, HeaderValue::from_static("br, ZSTD;Q=0"));
        assert_eq!(accepted_coding(&headers), Some(Coding::Brotli));
    }

    #[test]
    fn all_encodings_round_trip_even_for_small_json() {
        let body = r#"{"消息":"🧪"}"#.as_bytes();
        for coding in Coding::PREFERRED {
            let encoded = coding.encode(body).unwrap();
            let mut decoded = Vec::new();
            match coding {
                Coding::Zstd => decoded = zstd::stream::decode_all(&*encoded).unwrap(),
                Coding::Brotli => brotli::BrotliDecompress(&mut &*encoded, &mut decoded).unwrap(),
                Coding::Gzip => {
                    flate2::read::GzDecoder::new(&*encoded)
                        .read_to_end(&mut decoded)
                        .unwrap();
                }
                Coding::Deflate => {
                    flate2::read::ZlibDecoder::new(&*encoded)
                        .read_to_end(&mut decoded)
                        .unwrap();
                }
            }
            assert_eq!(decoded, body, "{}", coding.name());
        }
    }
}
