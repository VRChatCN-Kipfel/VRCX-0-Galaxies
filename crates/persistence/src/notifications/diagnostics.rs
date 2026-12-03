use crate::{
    common::{now_iso, strict_row_i64, strict_row_string, ParamsBuilder},
    realtime::{ensure_realtime_tables, normalize_user_table_prefix},
    DatabaseService, Error,
};
use vrcx_0_contracts::{
    notification_diagnostics::{
        NotificationDiagnosticsBySource, NotificationDiagnosticsQueryInput,
        NotificationDiagnosticsQueryOutput, NotificationTimestampAnomalyCounts,
    },
    vrcc_notification_source::VRCC_NOTIFICATION_SOURCE,
};

use super::source::{VRCC_NOTIFICATION_SOURCE_SQL, VRCHAT_NOTIFICATION_SOURCE_SQL};

use vrcx_0_core::time::{NOTIFICATION_CURSOR_MAX_MS, NOTIFICATION_CURSOR_MIN_MS};

fn diagnostics_sql(prefix: &str) -> String {
    let rows = ["notifications", "notifications_v2", "app_notification_log"]
        .map(|suffix| format!("SELECT type, created_at_ms FROM {prefix}_{suffix}"))
        .join(" UNION ALL ");
    format!(
        "WITH history AS ({rows}), classified AS (
            SELECT CASE WHEN {VRCC_NOTIFICATION_SOURCE_SQL} THEN 'vrcc'
                        WHEN {VRCHAT_NOTIFICATION_SOURCE_SQL} THEN 'vrchat' END AS source,
                   created_at_ms
            FROM history
        )
        SELECT source,
               COUNT(CASE WHEN created_at_ms IS NULL THEN 1 END),
               COUNT(CASE WHEN created_at_ms IS NOT NULL AND typeof(created_at_ms) <> 'integer' THEN 1 END),
               COUNT(CASE WHEN typeof(created_at_ms) = 'integer' AND
                   (created_at_ms < @min_ms OR created_at_ms > @max_ms) THEN 1 END)
        FROM classified WHERE source IS NOT NULL GROUP BY source"
    )
}

/// Account/source-wide physical history row counts, never keyword result counts.
/// One SQL statement returns both sources from one read snapshot. No conversion,
/// repair, migration, extra index, or per-page invocation is performed here.
pub fn notification_diagnostics_query(
    db: &DatabaseService,
    input: NotificationDiagnosticsQueryInput,
) -> Result<NotificationDiagnosticsQueryOutput, Error> {
    let mut output = NotificationDiagnosticsQueryOutput {
        by_source: NotificationDiagnosticsBySource::default(),
        queried_at: now_iso(),
    };
    let user = input.user_id.trim();
    if user.is_empty() {
        return Ok(output);
    }
    let prefix = normalize_user_table_prefix(user)?;
    ensure_realtime_tables(db, &prefix)?;
    let params = ParamsBuilder::new()
        .set("vrcc_type_prefix", VRCC_NOTIFICATION_SOURCE.type_prefix)
        .set("min_ms", NOTIFICATION_CURSOR_MIN_MS)
        .set("max_ms", NOTIFICATION_CURSOR_MAX_MS)
        .build();
    for row in db.execute(&diagnostics_sql(&prefix), &params)? {
        let counts = NotificationTimestampAnomalyCounts {
            null_count: strict_row_i64(&row, 1)?,
            noninteger_count: strict_row_i64(&row, 2)?,
            outofrange_count: strict_row_i64(&row, 3)?,
            total_count: 0,
        };
        let total_count = counts.null_count + counts.noninteger_count + counts.outofrange_count;
        let counts = NotificationTimestampAnomalyCounts {
            total_count,
            ..counts
        };
        match strict_row_string(&row, 0)?.as_str() {
            "vrchat" => output.by_source.vrchat = counts,
            "vrcc" => output.by_source.vrcc = counts,
            _ => {
                return Err(Error::Database(
                    "unknown notification diagnostics source".into(),
                ))
            }
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests;
