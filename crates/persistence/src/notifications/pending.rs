use super::{
    query,
    schema::{NOTIFICATION_V1_COLUMNS, NOTIFICATION_V2_COLUMNS},
};
use crate::{
    common::{strict_row_i64, ParamsBuilder},
    realtime::{ensure_realtime_tables, normalize_user_table_prefix},
    DatabaseService, Error,
};
use chrono::{DateTime, Utc};
use rusqlite::{functions::FunctionFlags, Connection};
use serde_json::Value;
use vrcx_0_contracts::notifications::{
    NotificationPendingCursor, NotificationPendingQueryInput, NotificationPendingQueryOutput,
};

/// Registered on every configured main/upgrade reader and writer connection.
pub(crate) fn register_pending_functions(conn: &Connection) -> Result<(), Error> {
    conn.create_scalar_function(
        "vrcx_notification_expired",
        2,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let text = ctx.get::<Option<String>>(0)?.unwrap_or_default();
            let now = DateTime::parse_from_rfc3339(&ctx.get::<String>(1)?)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?
                .with_timezone(&Utc);
            Ok(query::notification_expires_at_expired(&text, now))
        },
    )
    .map_err(Error::sqlite)
}

fn pending_sql(prefix: &str, cursor: bool, after: bool) -> String {
    let direction = if after { "ASC" } else { "DESC" };
    let valid_key = super::key::notification_valid_key_sql();
    // Version precedence is applied before pending filtering: a non-pending v2
    // must suppress an older pending v1 with the same id. App rows are always seen.
    let keys = format!("WITH pending AS MATERIALIZED (
        SELECT id, created_at_ms, 1 AS version FROM {prefix}_notifications n
        WHERE {valid_key} AND trim(id) <> '' AND type IN ('invite','requestInvite','friendRequest') AND COALESCE(expired,0) <> 1
          AND (type IN ('invite','requestInvite') OR (type='friendRequest' AND COALESCE(seen,0) <> 1))
          AND NOT EXISTS (SELECT 1 FROM {prefix}_notifications_v2 v WHERE v.id=n.id)
        UNION ALL
        SELECT id, created_at_ms, 2 AS version FROM {prefix}_notifications_v2
        WHERE {valid_key} AND trim(id) <> '' AND type IN ('friendRequest','invite','requestInvite','boop','group.invite','group.joinRequest','group.transfer','group.queueReady')
          AND vrcx_notification_expired(expires_at,@now)=0
          AND (type IN ('invite','requestInvite') OR COALESCE(seen,0) <> 1)
    ), page AS (
        SELECT * FROM pending {} ORDER BY created_at_ms {direction},id {direction} LIMIT @fetch_limit
    ), records AS (
        SELECT p.created_at_ms AS sort_ms,p.id AS sort_id,p.version,{} FROM page p
          JOIN {prefix}_notifications n ON p.version=1 AND n.id=p.id
        UNION ALL
        SELECT p.created_at_ms,p.id,p.version,{} FROM page p
          JOIN {prefix}_notifications_v2 n ON p.version=2 AND n.id=p.id
    )
    SELECT totals.total_count, records.* FROM (SELECT COUNT(*) AS total_count FROM pending) totals
      LEFT JOIN records ON 1=1 ORDER BY records.sort_ms {direction},records.sort_id {direction}",
        if !cursor { "" } else if after { "WHERE (created_at_ms,id) > (@cursor_ms,@cursor_id)" } else { "WHERE (created_at_ms,id) < (@cursor_ms,@cursor_id)" },
        NOTIFICATION_V1_COLUMNS.iter().map(|c|format!("n.{c}")).collect::<Vec<_>>().join(","),
        NOTIFICATION_V2_COLUMNS.iter().map(|c|format!("n.{c}")).collect::<Vec<_>>().join(","));
    keys
}

pub fn notification_pending_query(
    db: &DatabaseService,
    input: NotificationPendingQueryInput,
) -> Result<NotificationPendingQueryOutput, Error> {
    if !(1..=200).contains(&input.limit) {
        return Err(Error::InvalidData("pending limit must be 1..200".into()));
    }
    let has_before =
        !input.before_created_at.trim().is_empty() || !input.before_id.trim().is_empty();
    let after = !input.after_created_at.trim().is_empty() || !input.after_id.trim().is_empty();
    if has_before && after {
        return Err(Error::InvalidData(
            "pending before and after are mutually exclusive".into(),
        ));
    }
    let (at, id) = if after {
        (input.after_created_at.trim(), input.after_id.trim())
    } else {
        (input.before_created_at.trim(), input.before_id.trim())
    };
    if at.is_empty() != id.is_empty() {
        return Err(Error::InvalidData(
            "pending cursor requires both timestamp and id".into(),
        ));
    }
    let cursor = if at.is_empty() {
        None
    } else {
        Some(
            super::parse_notification_epoch_ms(at)
                .ok_or_else(|| Error::InvalidData("pending cursor requires RFC3339".into()))?,
        )
    };
    let now = Utc::now();
    let queried_at = now.to_rfc3339();
    let mut output = NotificationPendingQueryOutput {
        rows: vec![],
        total_count: 0,
        has_more: false,
        next_cursor: None,
        queried_at: queried_at.clone(),
    };
    let user = input.user_id.trim();
    if user.is_empty() {
        return Ok(output);
    }
    let prefix = normalize_user_table_prefix(user)?;
    ensure_realtime_tables(db, &prefix)?;
    db.ensure_schema_once(&format!("notification-pending:{prefix}"), || {
        db.execute_non_query(&format!("CREATE INDEX IF NOT EXISTS {prefix}_notifications_type_created_ms_id_idx ON {prefix}_notifications (type,created_at_ms DESC,id DESC)"), &Default::default())?;
        Ok(())
    })?;
    let mut params = ParamsBuilder::new()
        .set("now", queried_at)
        .set("fetch_limit", input.limit + 1)
        .build();
    if let Some(ms) = cursor {
        params.insert("@cursor_ms".into(), Value::from(ms));
        params.insert("@cursor_id".into(), Value::String(id.into()));
    }
    let records = db.execute(&pending_sql(&prefix, cursor.is_some(), after), &params)?;
    for record in records {
        output.total_count = strict_row_i64(&record, 0)?;
        if record[3].is_null() {
            continue;
        }
        let key = query::notification_db_key(&record, 1)?;
        let cursor_created_at = query::notification_db_cursor(key)?;
        let mut row = if strict_row_i64(&record, 3)? == 1 {
            query::notification_v1_list_item(query::notification_v1_from_row(&record[4..20])?)
        } else {
            query::notification_v2_list_item(query::notification_v2_from_row(&record[4..20])?, now)
        };
        row.cursor_created_at = cursor_created_at;
        output.rows.push(row);
    }
    output.has_more = output.rows.len() > input.limit as usize;
    output.rows.truncate(input.limit as usize);
    if output.has_more {
        output.next_cursor = output.rows.last().map(|row| NotificationPendingCursor {
            created_at: row.cursor_created_at.clone(),
            id: row.id.clone(),
        });
    }
    if after {
        output.rows.reverse();
    }
    Ok(output)
}

#[cfg(test)]
mod tests;
