//! Stored notification timestamp diagnostics, independent of history search and paging.

use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDiagnosticsQueryInput {
    pub user_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTimestampAnomalyCounts {
    pub null_count: i64,
    pub noninteger_count: i64,
    pub outofrange_count: i64,
    /// Sum of the three mutually exclusive anomaly categories, not all history rows.
    pub total_count: i64,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDiagnosticsBySource {
    pub vrchat: NotificationTimestampAnomalyCounts,
    pub vrcc: NotificationTimestampAnomalyCounts,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDiagnosticsQueryOutput {
    /// Physical stored rows across all three account notification tables; no ID deduplication.
    /// Uses the history source predicate, without search, cursor, seen or expiry restrictions.
    pub by_source: NotificationDiagnosticsBySource,
    pub queried_at: String,
}
