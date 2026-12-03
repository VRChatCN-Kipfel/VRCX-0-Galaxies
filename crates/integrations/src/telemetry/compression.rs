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
        let mut sent_coding = None;
        if let Some((coding, body)) = coding.zip(request.body().and_then(|body| body.as_bytes())) {
            match coding.encode(body) {
                Ok(compressed) => {
                    *request.body_mut() = Some(compressed.into());
                    request
                        .headers_mut()
                        .insert(CONTENT_ENCODING, HeaderValue::from_static(coding.name()));
                    request.headers_mut().remove(CONTENT_LENGTH);
                    sent_coding = Some(coding);
                }
                Err(_) => tracing::debug!("telemetry request compression failed"),
            }
        }

        let response = client.execute(request).await?;
        let advertised = response.url() == &url && response.headers().contains_key(ACCEPT_ENCODING);
        let rejected = response.status() == StatusCode::UNSUPPORTED_MEDIA_TYPE;
        if advertised || (rejected && sent_coding.is_some()) {
            let mut by_url = self.by_url.lock().expect("upload compression cache");
            if advertised {
                // Only direct responses can advertise upload codings for this URL.
                if let Some(coding) = accepted_coding(response.headers()) {
                    by_url.insert(url, coding);
                } else {
                    by_url.remove(&url);
                }
            } else if by_url.get(&url).copied() == sent_coding {
                // A redirect can forward our compressed body to a resource that rejects it.
                // Forget the coding for the original URL without applying the target's offer.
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

    #[tokio::test]
    async fn redirected_415_clears_original_coding_without_replaying_post() {
        for redirect_status in [307, 308] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/original", listener.local_addr().unwrap());
            let redirect = format!("HTTP/1.1 {redirect_status} Redirect\r\nLocation: /target\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            let server = tokio::spawn(async move {
                for (path, coding, response) in [
                    ("/original", None, "HTTP/1.1 200 OK\r\nAccept-Encoding: zstd\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("/original", Some("zstd"), &redirect),
                    ("/target", Some("zstd"), "HTTP/1.1 415 Unsupported Media Type\r\nAccept-Encoding: gzip\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("/original", None, &redirect),
                    ("/target", None, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                ] {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let (headers, body) = read_test_request(&mut stream).await;
                    assert!(headers.starts_with(&format!("POST {path} HTTP/1.1")));
                    assert_eq!(test_request_header(&headers, "content-encoding"), coding);
                    let decoded = if coding.is_some() {
                        zstd::stream::decode_all(body.as_slice()).unwrap()
                    } else {
                        body
                    };
                    assert_eq!(serde_json::from_slice::<serde_json::Value>(&decoded).unwrap(), json!({"basic": true}));
                    stream.write_all(response.as_bytes()).await.unwrap();
                }
            });
            let client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(2))
                .build()
                .unwrap();
            let compression = UploadCompression::default();
            for status in [
                StatusCode::OK,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                StatusCode::OK,
            ] {
                let request = client
                    .post(&url)
                    .json(&json!({"basic": true}))
                    .build()
                    .unwrap();
                let response = compression.execute(&client, request).await.unwrap();
                assert_eq!(response.status(), status);
            }
            server.await.unwrap();
        }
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
