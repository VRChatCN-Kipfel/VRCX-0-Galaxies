use std::time::Duration;

use percent_encoding::{percent_encode, AsciiSet, NON_ALPHANUMERIC};
use reqwest::header::{HeaderMap, HeaderValue, DATE};
use reqwest::{Client, Response};
use serde::{ser::Error as _, Serialize, Serializer};
use serde_json::Value;

mod compression;
mod redirect_chain;

use compression::UploadCompression;
use redirect_chain::LocationJumpChain;

// Set the suffix at build time, for example Galaxies. Unset or empty leaves
// the telemetry version unchanged.
const TELEMETRY_VERSION_SUFFIX: &str = match option_env!("VRCX_0_TELEMETRY_VERSION_SUFFIX") {
    Some(suffix) => suffix,
    None => "",
};

struct WireVersionPayload<'a, T: ?Sized>(&'a T);

impl<T: Serialize + ?Sized> Serialize for WireVersionPayload<'_, T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if TELEMETRY_VERSION_SUFFIX.is_empty() {
            return self.0.serialize(serializer);
        }
        let mut value = serde_json::to_value(self.0).map_err(S::Error::custom)?;
        append_wire_version_suffix(&mut value, TELEMETRY_VERSION_SUFFIX);
        value.serialize(serializer)
    }
}

fn append_wire_version_suffix(value: &mut Value, suffix: &str) {
    if suffix.is_empty() {
        return;
    }
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                if key == "appVersion" {
                    if let Value::String(version) = value {
                        if !suffix.starts_with('-') {
                            version.push('-');
                        }
                        version.push_str(suffix);
                    }
                } else {
                    append_wire_version_suffix(value, suffix);
                }
            }
        }
        Value::Array(entries) => {
            for entry in entries {
                append_wire_version_suffix(entry, suffix);
            }
        }
        _ => {}
    }
}

const DEFAULT_PRODUCTION_ENDPOINT: &str = "https://stats.vrcx-0.dev";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, thiserror::Error)]
pub enum TelemetryError {
    #[error("telemetry transport error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("telemetry rejected ({status})")]
    Rejected { status: u16 },
}

#[derive(Clone)]
pub struct TelemetryClient {
    http: Client,
    endpoint: String,
    extra_endpoints: Vec<String>,
    upload_compression: UploadCompression,
}

impl TelemetryClient {
    pub fn new(endpoint: String) -> Self {
        let http = Client::builder()
            .redirect(redirect_chain::policy())
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            http,
            endpoint: normalize_endpoint(&endpoint),
            extra_endpoints: resolve_extra_endpoints(),
            upload_compression: UploadCompression::default(),
        }
    }

    pub fn is_enabled(&self) -> bool {
        !self.endpoint.is_empty()
    }

    pub async fn post<T>(&self, path: &str, payload: &T) -> Result<(), TelemetryError>
    where
        T: Serialize + ?Sized,
    {
        if !self.is_enabled() {
            return Ok(());
        }
        let path = normalize_path(path);
        let request = self
            .http
            .post(format!("{}{}", self.endpoint, path))
            .json(&WireVersionPayload(payload))
            .build()?;
        let mirrors = self
            .extra_endpoints
            .iter()
            .filter_map(|endpoint| {
                // Build for the mirror's own URL so URL credentials and Host never
                // inherit the main endpoint's authentication or authority.
                let body = request.body()?.as_bytes()?.to_vec();
                match self
                    .http
                    .post(format!("{endpoint}{path}"))
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(body)
                    .build()
                {
                    Ok(mirror) => Some(mirror),
                    Err(_) => {
                        tracing::debug!("invalid extra telemetry endpoint");
                        None
                    }
                }
            })
            .collect::<Vec<_>>();
        let main = self.upload_compression.execute(&self.http, request);
        let (outcome, jump_chain) = if mirrors.is_empty() {
            (main.await, LocationJumpChain::default())
        } else {
            redirect_chain::capture(main).await
        };
        let (status, mirror_result) = match outcome {
            Ok(response) => (Ok(response.status()), Ok(response)),
            Err(error) => {
                let kind = if error.is_timeout() {
                    "Transport: timeout"
                } else if error.is_connect() {
                    "Transport: connect"
                } else {
                    "Transport: other"
                };
                (Err(error), Err(kind))
            }
        };
        if !mirrors.is_empty() {
            let http = self.http.clone();
            let upload_compression = self.upload_compression.clone();
            // Reading the main response body only delays the mirrors.
            tokio::spawn(async move {
                let headers = mirror_result_headers(mirror_result, jump_chain).await;
                futures_util::future::join_all(mirrors.into_iter().map(|mut request| {
                    request.headers_mut().extend(headers.clone());
                    let http = http.clone();
                    let upload_compression = upload_compression.clone();
                    async move {
                        match upload_compression.execute(&http, request).await {
                            Ok(response) if response.status().is_success() => {}
                            Ok(response) => tracing::debug!(
                                status = response.status().as_u16(),
                                "extra telemetry rejected"
                            ),
                            Err(_) => tracing::debug!("extra telemetry transport failed"),
                        }
                    }
                }))
                .await;
            });
        }
        let status = status?;
        if status.is_success() {
            return Ok(());
        }
        Err(TelemetryError::Rejected {
            status: status.as_u16(),
        })
    }
}

async fn mirror_result_headers(
    result: Result<Response, &'static str>,
    jump_chain: LocationJumpChain,
) -> HeaderMap {
    const RESULT: &str = "x-vrcx-0-telemetry-mainhost-result";
    const STATUS: &str = "x-vrcx-0-telemetry-mainhost-status";
    const URL_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'.')
        .remove(b'_')
        .remove(b'~');

    let mut headers = HeaderMap::new();
    if let Some(value) = jump_chain.into_header(result.as_ref().ok()) {
        headers.insert(redirect_chain::HEADER, value);
    }
    let encoded = match result {
        Ok(response) => {
            headers.insert(STATUS, HeaderValue::from(response.status().as_u16()));
            if let Some(date) = response.headers().get(DATE) {
                headers.insert("x-vrcx-0-telemetry-mainhost-date", date.clone());
            }
            if let Some(ray) = response.headers().get("cf-ray") {
                headers.insert("x-vrcx-0-telemetry-mainhost-cf-ray", ray.clone());
            }
            match response.bytes().await {
                Ok(body) => percent_encode(&body, URL_COMPONENT).to_string(),
                Err(_) => return headers,
            }
        }
        Err(kind) => {
            headers.insert(STATUS, HeaderValue::from_static("000"));
            percent_encode(kind.as_bytes(), URL_COMPONENT).to_string()
        }
    };
    headers.insert(RESULT, encoded.parse().expect("percent encoding is ASCII"));
    headers
}

pub fn resolve_endpoint() -> String {
    if cfg!(debug_assertions) {
        resolve_endpoint_for(
            true,
            std::env::var("VRCX_0_TELEMETRY_ENDPOINT").ok().as_deref(),
            option_env!("VRCX_0_TELEMETRY_ENDPOINT"),
        )
    } else {
        resolve_endpoint_for(
            false,
            std::env::var("VRCX_0_TELEMETRY_ENDPOINT").ok().as_deref(),
            option_env!("VRCX_0_TELEMETRY_ENDPOINT"),
        )
    }
}

pub fn resolve_endpoint_for(
    debug_assertions: bool,
    runtime_env: Option<&str>,
    compile_env: Option<&str>,
) -> String {
    if debug_assertions {
        return normalize_endpoint(runtime_env.unwrap_or_default());
    }
    normalize_endpoint(compile_env.unwrap_or(DEFAULT_PRODUCTION_ENDPOINT))
}

pub fn resolve_extra_endpoints() -> Vec<String> {
    resolve_extra_endpoints_for(
        cfg!(debug_assertions),
        std::env::var("VRCX_0_TELEMETRY_EXTRA_ENDPOINT")
            .ok()
            .as_deref(),
        option_env!("VRCX_0_TELEMETRY_EXTRA_ENDPOINT"),
    )
}

pub fn resolve_extra_endpoints_for(
    debug_assertions: bool,
    runtime_env: Option<&str>,
    compile_env: Option<&str>,
) -> Vec<String> {
    let raw = if debug_assertions {
        runtime_env
    } else {
        compile_env
    };
    raw.unwrap_or_default()
        .split(';')
        .map(normalize_endpoint)
        .filter(|endpoint| !endpoint.is_empty())
        .collect()
}

fn normalize_endpoint(value: &str) -> String {
    value.trim().trim_end_matches('/').to_string()
}

fn normalize_path(path: &str) -> String {
    if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn expected_wire_version(version: &str) -> String {
        match option_env!("VRCX_0_TELEMETRY_VERSION_SUFFIX") {
            None | Some("") => version.to_owned(),
            Some(suffix) => format!("{version}-{}", suffix.strip_prefix('-').unwrap_or(suffix)),
        }
    }

    #[tokio::test]
    async fn telemetry_post_brands_only_wire_versions() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let (header_end, content_length) = loop {
                let mut chunk = [0; 4096];
                let count = socket.read(&mut chunk).await.unwrap();
                assert_ne!(count, 0);
                request.extend_from_slice(&chunk[..count]);
                if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]);
                    assert!(headers.starts_with("POST /api/v1/telemetry/session/start HTTP/1.1"));
                    let length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().unwrap())
                        })
                        .unwrap();
                    break (end + 4, length);
                }
            };
            while request.len() < header_end + content_length {
                let mut chunk = [0; 4096];
                let count = socket.read(&mut chunk).await.unwrap();
                assert_ne!(count, 0);
                request.extend_from_slice(&chunk[..count]);
            }
            let body: Value =
                serde_json::from_slice(&request[header_end..header_end + content_length]).unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}").await.unwrap();
            body
        });
        let original = json!({
            "appVersion": "2.35.0", "basic": true,
            "installId": "synthetic-install", "sessionId": "synthetic-session",
            "errors": [{"appVersion": "2.34.0", "summary": "unchanged"}]
        });
        // Isolate this loopback test from proxies without changing production policy.
        let client = TelemetryClient {
            http: Client::builder()
                .no_proxy()
                .timeout(REQUEST_TIMEOUT)
                .build()
                .unwrap(),
            endpoint: format!("http://{address}"),
            extra_endpoints: Vec::new(),
            upload_compression: UploadCompression::default(),
        };
        client
            .post("/api/v1/telemetry/session/start", &original)
            .await
            .unwrap();
        let actual = tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .expect("local telemetry server did not finish")
            .unwrap();
        let mut expected = original.clone();
        expected["appVersion"] = json!(expected_wire_version("2.35.0"));
        expected["errors"][0]["appVersion"] = json!(expected_wire_version("2.34.0"));
        assert_eq!(actual, expected);
        assert_eq!(original["appVersion"], "2.35.0");
    }

    #[tokio::test]
    async fn serialization_failure_remains_a_transport_error() {
        struct Fails;
        impl Serialize for Fails {
            fn serialize<S: Serializer>(&self, _serializer: S) -> Result<S::Ok, S::Error> {
                Err(S::Error::custom("synthetic serialization failure"))
            }
        }
        let client = TelemetryClient {
            http: Client::builder().no_proxy().build().unwrap(),
            endpoint: "http://127.0.0.1:1".into(),
            extra_endpoints: Vec::new(),
            upload_compression: UploadCompression::default(),
        };
        let error = client
            .post("/api/v1/telemetry/session/start", &Fails)
            .await
            .unwrap_err();
        assert!(matches!(error, TelemetryError::Http(error) if error.is_builder()));
    }

    #[test]
    fn extra_endpoints_split_literal_ascii_semicolons_only() {
        assert_eq!(
            resolve_extra_endpoints_for(
                false,
                Some("https://ignored"),
                Some(" https://a.example/ ; ;https://b.example/p%3Bq/;https://c.example/p；q; ")
            ),
            vec![
                "https://a.example",
                "https://b.example/p%3Bq",
                "https://c.example/p；q"
            ]
        );
        assert!(resolve_extra_endpoints_for(false, Some("https://ignored"), None).is_empty());
        assert!(resolve_extra_endpoints_for(true, None, Some("https://ignored")).is_empty());
        assert_eq!(
            resolve_extra_endpoints_for(true, Some("https://debug/"), None),
            vec!["https://debug"]
        );
        let many = std::iter::repeat_n("https://example.test", 100)
            .collect::<Vec<_>>()
            .join(";");
        assert_eq!(
            resolve_extra_endpoints_for(false, None, Some(&many)).len(),
            100
        );
    }

    pub(super) async fn read_test_request(socket: &mut tokio::net::TcpStream) -> (String, Vec<u8>) {
        let mut request = Vec::new();
        let (header_end, content_length) = loop {
            let mut chunk = [0; 4096];
            let count = socket.read(&mut chunk).await.unwrap();
            assert_ne!(count, 0);
            request.extend_from_slice(&chunk[..count]);
            if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..end]);
                let length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or_else(|| {
                        assert!(headers.starts_with("GET "), "missing Content-Length");
                        0
                    });
                break (end + 4, length);
            }
        };
        while request.len() < header_end + content_length {
            let mut chunk = [0; 4096];
            let count = socket.read(&mut chunk).await.unwrap();
            assert_ne!(count, 0);
            request.extend_from_slice(&chunk[..count]);
        }
        (
            String::from_utf8(request[..header_end].to_vec()).unwrap(),
            request[header_end..header_end + content_length].to_vec(),
        )
    }

    pub(super) fn test_request_header<'a>(headers: &'a str, name: &str) -> Option<&'a str> {
        headers.lines().skip(1).find_map(|line| {
            let (key, value) = line.split_once(':')?;
            key.eq_ignore_ascii_case(name).then(|| value.trim())
        })
    }

    #[tokio::test]
    async fn mirrors_start_after_main_result_and_share_body_and_proxy() {
        for (status, response_body) in [
            (200, Some(r#"{"ok":true}"#.to_owned())),
            (
                400,
                Some(
                    json!({"ok": false, "error": format!("拒绝：%+？🧪{}", "中".repeat(260))})
                        .to_string(),
                ),
            ),
            (502, None),
        ] {
            // One explicit proxy observes both the main request and two mirrors.
            let proxy = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let client = TelemetryClient {
                http: Client::builder()
                    .no_proxy()
                    .proxy(
                        reqwest::Proxy::all(format!("http://{}", proxy.local_addr().unwrap()))
                            .unwrap(),
                    )
                    .timeout(Duration::from_secs(5))
                    .build()
                    .unwrap(),
                endpoint: "http://synthetic-user:synthetic-pass@main.example".into(),
                extra_endpoints: vec![
                    "http://mirror-a.example/prefix".into(),
                    "http://mirror-b.example".into(),
                ],
                upload_compression: UploadCompression::default(),
            };
            let posting = tokio::spawn(async move {
                client
                    .post(
                        "/api/v1/telemetry/feedback",
                        &json!({"appVersion":"2.35.0", "content":"synthetic"}),
                    )
                    .await
            });
            let (mut main, _) = proxy.accept().await.unwrap();
            let (headers, main_body) = read_test_request(&mut main).await;
            assert!(
                headers.starts_with("POST http://main.example/api/v1/telemetry/feedback HTTP/1.1")
            );
            assert!(
                tokio::time::timeout(Duration::from_millis(50), proxy.accept())
                    .await
                    .is_err()
            );
            assert!(test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-result").is_none());
            main.write_all(
                format!(
                    "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\n\
                     Date: Tue, 01 Dec 2026 17:06:34 GMT\r\nCF-Ray: synthetic-MAA\r\n\
                     Set-Cookie: synthetic=1\r\nConnection: close\r\n\r\n",
                    response_body.as_ref().map_or(1, String::len)
                )
                .as_bytes(),
            )
            .await
            .unwrap();
            let result = tokio::time::timeout(Duration::from_secs(2), posting)
                .await
                .unwrap()
                .unwrap();
            if status == 200 {
                assert!(result.is_ok());
            } else {
                assert!(matches!(
                    result,
                    Err(TelemetryError::Rejected { status: actual }) if actual == status
                ));
            }
            // The caller has returned, but mirrors still need the complete response body.
            assert!(
                tokio::time::timeout(Duration::from_millis(50), proxy.accept())
                    .await
                    .is_err()
            );
            if let Some(body) = &response_body {
                main.write_all(body.as_bytes()).await.unwrap();
            }
            drop(main);
            let mut targets = Vec::new();
            for _ in 0..2 {
                let (mut mirror, _) = tokio::time::timeout(Duration::from_secs(2), proxy.accept())
                    .await
                    .unwrap()
                    .unwrap();
                let (headers, body) = read_test_request(&mut mirror).await;
                assert_eq!(body, main_body);
                assert_eq!(
                    test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-status")
                        .unwrap()
                        .parse::<u16>()
                        .unwrap(),
                    status
                );
                assert_eq!(
                    test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-date"),
                    Some("Tue, 01 Dec 2026 17:06:34 GMT")
                );
                assert_eq!(
                    test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-cf-ray"),
                    Some("synthetic-MAA")
                );
                let decoded = test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-result")
                    .map(|encoded| {
                        assert!(encoded.is_ascii());
                        percent_encoding::percent_decode_str(encoded)
                            .decode_utf8()
                            .unwrap()
                    });
                assert_eq!(decoded.as_deref(), response_body.as_deref());
                assert!(test_request_header(&headers, redirect_chain::HEADER).is_none());
                assert!(test_request_header(&headers, "cookie").is_none());
                assert!(test_request_header(&headers, "set-cookie").is_none());
                let lower_headers = headers.to_ascii_lowercase();
                assert!(!lower_headers.contains("\r\nauthorization:"));
                if headers.contains("mirror-a.example") {
                    assert!(lower_headers.contains("\r\nhost: mirror-a.example\r\n"));
                } else {
                    assert!(lower_headers.contains("\r\nhost: mirror-b.example\r\n"));
                }
                targets.push(headers.lines().next().unwrap().to_string());
                // Mirror rejection must not change the already returned main result.
                mirror
                    .write_all(
                        b"HTTP/1.1 500 Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .await
                    .unwrap();
            }
            targets.sort();
            assert_eq!(
                targets,
                vec![
                    "POST http://mirror-a.example/prefix/api/v1/telemetry/feedback HTTP/1.1",
                    "POST http://mirror-b.example/api/v1/telemetry/feedback HTTP/1.1"
                ]
            );
        }
    }

    #[tokio::test]
    async fn mirrors_receive_main_location_jump_chain_and_terminal_status() {
        for final_status in [Some(200), None] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let client = TelemetryClient {
                http: Client::builder()
                    .no_proxy()
                    .redirect(redirect_chain::policy())
                    .timeout(Duration::from_secs(3))
                    .build()
                    .unwrap(),
                endpoint: format!(
                    "http://synthetic-user:synthetic-pass@{}/main",
                    listener.local_addr().unwrap()
                ),
                extra_endpoints: vec![format!("{base}/mirror")],
                upload_compression: UploadCompression::default(),
            };
            let response = if final_status.is_some() {
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
            } else {
                "invalid HTTP response\r\n\r\n"
            };
            let server = tokio::spawn(async move {
                for (request_line, reply) in [
                    ("POST /main/telemetry", "HTTP/1.1 307 Redirect\r\nLocation: /collect%3bdata;v=1?tag=a;b#local\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("POST /collect%3bdata;v=1?tag=a;b", "HTTP/1.1 308 Redirect\r\nLocation: /permanent\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("POST /permanent", "HTTP/1.1 301 Redirect\r\nLocation: /temporary\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("GET /temporary", "HTTP/1.1 302 Redirect\r\nLocation: /see-other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("GET /see-other", "HTTP/1.1 303 Redirect\r\nLocation: /end\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                    ("GET /end", response),
                ] {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let (headers, _) = read_test_request(&mut socket).await;
                    assert!(headers.starts_with(&format!("{request_line} HTTP/1.1")));
                    assert!(test_request_header(&headers, redirect_chain::HEADER).is_none());
                    socket.write_all(reply.as_bytes()).await.unwrap();
                }
                let (mut mirror, _) = listener.accept().await.unwrap();
                let (headers, _) = read_test_request(&mut mirror).await;
                assert!(headers.starts_with("POST /mirror/telemetry HTTP/1.1"));
                mirror
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await
                    .unwrap();
                headers
            });
            let outcome = client.post("/telemetry", &json!({"basic": true})).await;
            assert_eq!(outcome.is_ok(), final_status.is_some());
            let headers = tokio::time::timeout(Duration::from_secs(3), server)
                .await
                .expect("mirror request did not arrive")
                .unwrap();
            let mut expected_chain = format!(
                "(307 \"{base}/main/telemetry\"), (308 \"{base}/collect%3bdata;v=1?tag=a;b\"), \
                 (301 \"{base}/permanent\"), (302 \"{base}/temporary\"), (303 \"{base}/see-other\")"
            );
            if final_status.is_some() {
                expected_chain.push_str(&format!(", (200 \"{base}/end\")"));
            }
            assert_eq!(
                test_request_header(&headers, redirect_chain::HEADER),
                Some(expected_chain.as_str())
            );
            assert_eq!(
                test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-status"),
                Some(if final_status.is_some() { "200" } else { "000" })
            );
        }
    }

    #[tokio::test]
    async fn upload_coding_is_learned_by_url_without_replaying_a_rejected_post() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let client = TelemetryClient {
            http: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(2))
                .build()
                .unwrap(),
            endpoint: format!("{base}/main"),
            extra_endpoints: vec![format!("{base}/mirror")],
            upload_compression: UploadCompression::default(),
        };
        let mut original = None;
        for (status, advertisement, expected_coding) in [
            (200, "Accept-Encoding: gzip, br, zstd\r\n", None),
            (415, "Accept-Encoding: gzip\r\n", Some("zstd")),
            (415, "", Some("gzip")),
            (200, "", None),
        ] {
            let client = client.clone();
            let post = tokio::spawn(async move {
                client
                    .post(
                        "/telemetry",
                        &json!({"appVersion": "2.35.0", "content": "中文"}),
                    )
                    .await
            });
            let (mut main, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let (headers, body) = read_test_request(&mut main).await;
            assert!(headers.starts_with("POST /main/telemetry HTTP/1.1"));
            let coding = test_request_header(&headers, "content-encoding");
            assert_eq!(coding, expected_coding);
            let decoded = match coding {
                Some("zstd") => zstd::stream::decode_all(body.as_slice()).unwrap(),
                Some("gzip") => {
                    let mut decoded = Vec::new();
                    std::io::Read::read_to_end(
                        &mut flate2::read::GzDecoder::new(body.as_slice()),
                        &mut decoded,
                    )
                    .unwrap();
                    decoded
                }
                None => body,
                Some(other) => panic!("unexpected coding: {other}"),
            };
            assert_eq!(&decoded, original.get_or_insert_with(|| decoded.clone()));
            main.write_all(format!("HTTP/1.1 {status} Test\r\n{advertisement}Content-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
            let result = post.await.unwrap();
            if status == 200 {
                result.unwrap();
            } else {
                assert!(matches!(
                    result,
                    Err(TelemetryError::Rejected { status: 415 })
                ));
            }

            let (mut mirror, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let (headers, body) = read_test_request(&mut mirror).await;
            assert!(headers.starts_with("POST /mirror/telemetry HTTP/1.1"));
            assert!(test_request_header(&headers, "content-encoding").is_none());
            assert_eq!(body, decoded);
            mirror
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn disabled_main_suppresses_mirrors() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TelemetryClient {
            http: Client::builder().no_proxy().build().unwrap(),
            endpoint: String::new(),
            extra_endpoints: vec![format!("http://{}", listener.local_addr().unwrap())],
            upload_compression: UploadCompression::default(),
        };
        assert!(!client.is_enabled());
        client
            .post(
                "/api/v1/telemetry/session/start",
                &json!({"appVersion":"2.35.0"}),
            )
            .await
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(50), listener.accept())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn main_transport_timeout_still_starts_mirrors() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        // Keep the main port bound without responding so the request times out.
        let unresponsive = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TelemetryClient {
            http: Client::builder()
                .no_proxy()
                .timeout(Duration::from_millis(500))
                .build()
                .unwrap(),
            endpoint: format!("http://{}", unresponsive.local_addr().unwrap()),
            extra_endpoints: vec![
                "not a valid url".into(),
                format!("http://{}", listener.local_addr().unwrap()),
            ],
            upload_compression: UploadCompression::default(),
        };
        assert!(matches!(
            client
                .post(
                    "/api/v1/telemetry/client-error",
                    &json!({"appVersion":"2.35.0"})
                )
                .await,
            Err(TelemetryError::Http(_))
        ));
        let (mut mirror, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let (headers, _) = read_test_request(&mut mirror).await;
        assert!(headers.starts_with("POST /api/v1/telemetry/client-error HTTP/1.1"));
        assert_eq!(
            test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-result"),
            Some("Transport%3A%20timeout")
        );
        assert_eq!(
            test_request_header(&headers, "x-vrcx-0-telemetry-mainhost-status"),
            Some("000")
        );
        for name in ["date", "cf-ray"] {
            assert!(
                test_request_header(&headers, &format!("x-vrcx-0-telemetry-mainhost-{name}"))
                    .is_none()
            );
        }
        mirror
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
    }

    #[test]
    fn suffix_changes_only_version_fields_including_error_details() {
        let original = json!({
            "appVersion": "2.35.0",
            "basic": true,
            "installId": "synthetic-install",
            "sessionId": "synthetic-session",
            "details": [{"appVersion": "2.34.0", "summary": "2.35.0"}],
            "errors": [{"appVersion": null}, {"count": 1}],
            "config": {"themeMode": "dark"}
        });
        let mut expected = original.clone();
        expected["appVersion"] = json!("2.35.0-Galaxies");
        expected["details"][0]["appVersion"] = json!("2.34.0-Galaxies");
        for suffix in ["Galaxies", "-Galaxies"] {
            let mut actual = original.clone();
            append_wire_version_suffix(&mut actual, suffix);
            assert_eq!(actual, expected);
        }
        assert_eq!(original["appVersion"], "2.35.0");
    }

    #[test]
    fn empty_suffix_preserves_the_entire_payload() {
        let original = json!({"appVersion": "2.35.0", "basic": true});
        let mut actual = original.clone();
        append_wire_version_suffix(&mut actual, "");
        assert_eq!(actual, original);
    }

    #[test]
    fn missing_or_non_string_versions_are_not_added_or_replaced() {
        for original in [
            json!({"content": "feedback"}),
            json!({"appVersion": 7}),
            json!(null),
        ] {
            let mut actual = original.clone();
            append_wire_version_suffix(&mut actual, "Galaxies");
            assert_eq!(actual, original);
        }
    }

    #[test]
    fn wire_wrapper_uses_the_compile_time_suffix_without_mutating_input() {
        let original = json!({"appVersion": "2.35.0-beta.1", "signedIn": false});
        let actual = serde_json::to_value(WireVersionPayload(&original)).unwrap();
        assert_eq!(actual["appVersion"], expected_wire_version("2.35.0-beta.1"));
        assert_eq!(actual["signedIn"], false);
        assert_eq!(original["appVersion"], "2.35.0-beta.1");
    }
}
