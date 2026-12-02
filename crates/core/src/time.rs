use chrono::{DateTime, SecondsFormat, Utc};

pub fn iso_millis(value: DateTime<Utc>) -> String {
    value.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Inclusive stored millisecond bounds for a UTC cursor that round-trips through RFC3339.
/// RFC3339 uses four-digit years (0000..9999), narrower than chrono's timestamp range.
pub const NOTIFICATION_CURSOR_MIN_MS: i64 = -62_167_219_200_000;
pub const NOTIFICATION_CURSOR_MAX_MS: i64 = 253_402_300_799_999;

/// Notification ordering contract v1: strict RFC3339, truncated epoch milliseconds.
pub fn parse_notification_epoch_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|date| date.timestamp_millis())
}

/// Malformed legacy notification timestamps retain the historical zero key.
pub fn notification_epoch_ms(value: &str) -> i64 {
    parse_notification_epoch_ms(value).unwrap_or(0)
}

/// A legal cursor representation of the ordering key, independent of display text.
pub fn notification_cursor_created_at(value: &str) -> String {
    let date = DateTime::<Utc>::from_timestamp_millis(notification_epoch_ms(value))
        .expect("RFC3339 notification millisecond keys fit chrono's timestamp range");
    iso_millis(date)
}

pub fn now_iso() -> String {
    iso_millis(Utc::now())
}

pub fn now_unix_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

#[cfg(test)]
mod tests {
    use super::iso_millis;
    use chrono::{TimeZone, Utc};

    #[test]
    fn notification_cursor_preserves_ordering_key_without_changing_legacy_text() {
        for (value, expected) in [
            ("not-a-date", "1970-01-01T00:00:00.000Z"),
            ("", "1970-01-01T00:00:00.000Z"),
            ("2026-04-04T08:00:00.1239+08:00", "2026-04-04T00:00:00.123Z"),
            ("1969-12-31T23:59:59.9999Z", "1969-12-31T23:59:59.999Z"),
        ] {
            let cursor = super::notification_cursor_created_at(value);
            assert_eq!(cursor, expected);
            assert_eq!(
                super::parse_notification_epoch_ms(&cursor),
                Some(super::notification_epoch_ms(value))
            );
        }
    }

    #[test]
    fn renders_utc_with_millisecond_precision() {
        let value = Utc
            .with_ymd_and_hms(2026, 7, 21, 10, 30, 15)
            .unwrap()
            .checked_add_signed(chrono::Duration::milliseconds(250))
            .unwrap();

        assert_eq!(iso_millis(value), "2026-07-21T10:30:15.250Z");
    }
}
