use vrcx_0_core::time::{NOTIFICATION_CURSOR_MAX_MS, NOTIFICATION_CURSOR_MIN_MS};

/// Reject anomalous storage keys before LIMIT/counting; epoch zero is valid.
/// Bounds are trusted core constants, never caller-provided SQL text.
pub(super) fn notification_valid_key_sql() -> String {
    format!(
        "(typeof(created_at_ms) = 'integer' AND created_at_ms BETWEEN {NOTIFICATION_CURSOR_MIN_MS} AND {NOTIFICATION_CURSOR_MAX_MS})"
    )
}
