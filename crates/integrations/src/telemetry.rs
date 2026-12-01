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
        let response = self
            .http
            .post(format!("{}{}", self.endpoint, normalize_path(path)))
            .json(&WireVersionPayload(payload))
            .send()
            .await?;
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
        };
        let error = client
            .post("/api/v1/telemetry/session/start", &Fails)
            .await
            .unwrap_err();
        assert!(matches!(error, TelemetryError::Http(error) if error.is_builder()));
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
