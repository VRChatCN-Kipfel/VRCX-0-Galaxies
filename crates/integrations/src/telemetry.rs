use std::time::Duration;

use reqwest::Client;
use serde::{ser::Error as _, Serialize, Serializer};
use serde_json::Value;

// This fork brands only telemetry wire versions. An explicitly empty build-time
// value restores upstream wire versions; runtime environment changes have no effect.
const TELEMETRY_VERSION_SUFFIX: &str = match option_env!("VRCX_0_TELEMETRY_VERSION_SUFFIX") {
    Some(suffix) => suffix,
    None => "-Galaxies",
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
}

impl TelemetryClient {
    pub fn new(endpoint: String) -> Self {
        let http = Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            http,
            endpoint: normalize_endpoint(&endpoint),
            extra_endpoints: resolve_extra_endpoints(),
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
        // The main request resolves first, including HTTP rejection or transport failure.
        // Mirrors never delay its acknowledgement or affect the caller's retry policy.
        let result = self.http.execute(request).await;
        if !mirrors.is_empty() {
            let http = self.http.clone();
            tokio::spawn(async move {
                futures_util::future::join_all(mirrors.into_iter().map(|request| {
                    let http = http.clone();
                    async move {
                        match http.execute(request).await {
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
        let response = result?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(TelemetryError::Rejected {
            status: response.status().as_u16(),
        })
    }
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
        expected["appVersion"] = json!(format!("2.35.0{TELEMETRY_VERSION_SUFFIX}"));
        expected["errors"][0]["appVersion"] = json!(format!("2.34.0{TELEMETRY_VERSION_SUFFIX}"));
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

    async fn read_test_request(socket: &mut tokio::net::TcpStream) -> (String, Vec<u8>) {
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
        (
            String::from_utf8(request[..header_end].to_vec()).unwrap(),
            request[header_end..header_end + content_length].to_vec(),
        )
    }

    #[tokio::test]
    async fn mirrors_start_after_main_result_and_share_body_and_proxy() {
        for status in [200, 400] {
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
            main.write_all(
                format!("HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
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
                    Err(TelemetryError::Rejected { status: 400 })
                ));
            }
            let mut targets = Vec::new();
            for _ in 0..2 {
                let (mut mirror, _) = tokio::time::timeout(Duration::from_secs(2), proxy.accept())
                    .await
                    .unwrap()
                    .unwrap();
                let (headers, body) = read_test_request(&mut mirror).await;
                assert_eq!(body, main_body);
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
    async fn disabled_main_suppresses_mirrors() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = TelemetryClient {
            http: Client::builder().no_proxy().build().unwrap(),
            endpoint: String::new(),
            extra_endpoints: vec![format!("http://{}", listener.local_addr().unwrap())],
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
    async fn main_transport_failure_still_starts_mirrors() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_address = closed.local_addr().unwrap();
        drop(closed);
        let client = TelemetryClient {
            http: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(2))
                .build()
                .unwrap(),
            endpoint: format!("http://{closed_address}"),
            extra_endpoints: vec![
                "not a valid url".into(),
                format!("http://{}", listener.local_addr().unwrap()),
            ],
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
        let mut actual = original.clone();
        append_wire_version_suffix(&mut actual, "-Galaxies");
        let mut expected = original.clone();
        expected["appVersion"] = json!("2.35.0-Galaxies");
        expected["details"][0]["appVersion"] = json!("2.34.0-Galaxies");
        assert_eq!(actual, expected);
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
            append_wire_version_suffix(&mut actual, "-Galaxies");
            assert_eq!(actual, original);
        }
    }

    #[test]
    fn wire_wrapper_uses_the_compile_time_suffix_without_mutating_input() {
        let original = json!({"appVersion": "2.35.0-beta.1", "signedIn": false});
        let actual = serde_json::to_value(WireVersionPayload(&original)).unwrap();
        assert_eq!(
            actual["appVersion"],
            format!("2.35.0-beta.1{TELEMETRY_VERSION_SUFFIX}")
        );
        assert_eq!(actual["signedIn"], false);
        assert_eq!(original["appVersion"], "2.35.0-beta.1");
    }
}
