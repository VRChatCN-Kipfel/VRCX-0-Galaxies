//! Notification ordering contract: RFC3339 instants, truncated to epoch milliseconds.
//! Keep the original text; malformed legacy values retain the historical zero key.

pub(crate) fn parse_notification_epoch_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|date| date.timestamp_millis())
}

pub(crate) fn notification_epoch_ms(value: &str) -> i64 {
    parse_notification_epoch_ms(value).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_millisecond_truncation_and_normalizes_offsets() {
        let at = 1_775_260_800_123;
        for value in [
            "2026-04-04T00:00:00.123Z",
            "2026-04-04T00:00:00.1234Z",
            "2026-04-04T00:00:00.1239Z",
            "2026-04-04T08:00:00.123999999+08:00",
        ] {
            assert_eq!(notification_epoch_ms(value), at, "{value}");
        }
        assert_eq!(notification_epoch_ms("2026-04-04T00:00:00Z"), at - 123);
        assert_eq!(notification_epoch_ms("2026-04-04T00:00:00.000Z"), at - 123);
        assert_eq!(notification_epoch_ms("2026-04-04T00:00:00.1Z"), at - 23);
        assert_eq!(notification_epoch_ms("1969-12-31T23:59:59.9999Z"), -1);
        assert_eq!(notification_epoch_ms("not-a-date"), 0);
        assert_eq!(parse_notification_epoch_ms("not-a-date"), None);
        assert_eq!(parse_notification_epoch_ms("2026-04-04"), None);
    }
}
