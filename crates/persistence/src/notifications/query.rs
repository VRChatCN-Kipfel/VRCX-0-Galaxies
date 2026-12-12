use std::collections::HashMap;

use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use vrcx_0_contracts::vrcc_notification_source::VRCC_NOTIFICATION_SOURCE;
use vrcx_0_core::notification_group::{notification_group_key, NotificationGroupFacts};

use crate::common::{
    add_list_params, normalize_text, now_iso, parse_json_value, strict_row_i64, strict_row_string,
    DbParams, ParamsBuilder,
};
use crate::database::DatabaseService;
use crate::realtime::{ensure_realtime_tables, normalize_user_table_prefix};
use crate::Error;

use super::key::notification_valid_key_sql;
use super::schema::{APP_NOTIFICATION_COLUMNS, NOTIFICATION_V1_COLUMNS, NOTIFICATION_V2_COLUMNS};
use super::types::*;

fn notification_select_sql(table: &str, columns: &[&str], where_sql: &str, limit: bool) -> String {
    notification_ordered_select_sql(table, columns, where_sql, limit, false)
}

fn notification_ordered_select_sql(
    table: &str,
    columns: &[&str],
    where_sql: &str,
    limit: bool,
    after: bool,
) -> String {
    let limit_sql = if limit { " LIMIT @limit" } else { "" };
    let direction = if after { "ASC" } else { "DESC" };
    format!(
        "SELECT {} FROM {table}{where_sql} ORDER BY created_at_ms {direction}, id {direction}{limit_sql}",
        columns.join(", ")
    )
}

fn notification_unseen_v2_select_sql(table: &str) -> String {
    notification_select_sql(
        table,
        NOTIFICATION_V2_COLUMNS,
        " WHERE seen = 0 AND (expires_at IS NULL OR expires_at = '' OR expires_at > @now)",
        false,
    )
}

fn notification_filter_params(
    filters: &[String],
    search: &str,
    search_columns: &[&str],
    cursor: Option<(i64, &str, bool)>,
) -> (String, DbParams) {
    let mut params = HashMap::new();
    let mut clauses = Vec::new();
    let filters = filters
        .iter()
        .map(normalize_text)
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    let type_placeholders = add_list_params(&mut params, &filters, "notification_type");
    if !type_placeholders.is_empty() {
        clauses.push(format!("type IN ({})", type_placeholders.join(", ")));
    }

    let search = normalize_text(search).to_lowercase();
    if !search.is_empty() {
        // LIKE 的通配符和转义符按字面匹配；保留既有 SQLite LOWER 大小写规则。
        let search = search
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        params.insert("@search_like".into(), Value::String(format!("%{search}%")));
        clauses.push(format!(
            "({})",
            search_columns
                .iter()
                .map(|column| format!(
                    "LOWER(COALESCE({column}, '')) LIKE @search_like ESCAPE '\\'"
                ))
                .collect::<Vec<_>>()
                .join(" OR ")
        ));
    }

    if let Some((created_at_ms, id, after)) = cursor {
        let id = id.trim();
        let direction = if after { "after" } else { "before" };
        let operator = if after { ">" } else { "<" };
        let time_param = format!("@{direction}_created_at_ms");
        let id_param = format!("@{direction}_id");
        params.insert(time_param.clone(), Value::from(created_at_ms));
        if id.is_empty() {
            // A time-only cursor skips the entire millisecond, by contract.
            clauses.push(format!("created_at_ms {operator} {time_param}"));
        } else {
            params.insert(id_param.clone(), Value::String(id.to_string()));
            clauses.push(format!(
                "(created_at_ms, id) {operator} ({time_param}, {id_param})"
            ));
        }
    }

    if clauses.is_empty() {
        (String::new(), params)
    } else {
        (format!(" WHERE {}", clauses.join(" AND ")), params)
    }
}

#[cfg(test)]
fn notification_date_millis(value: &str) -> i64 {
    super::notification_epoch_ms(value)
}

pub(super) fn notification_expires_at_expired(value: &str, now: DateTime<Utc>) -> bool {
    if value.trim().is_empty() {
        return false;
    }
    DateTime::parse_from_rfc3339(value)
        .map(|date| date <= now)
        .unwrap_or(false)
}

// 固定 JSON 字段只搜索解码后的值，不搜索键、图片 URL 或未知载荷。
// 历史数据可能不是合法 JSON；先替换为对象，避免 json_extract 报错。
fn notification_json_search_field(column: &str, key: &str) -> String {
    format!("json_extract(CASE WHEN json_valid({column}) THEN {column} ELSE '{{}}' END, '$.{key}')")
}

fn with_group_key(mut notification: NotificationListItemOutput) -> NotificationListItemOutput {
    notification.group_key = notification_group_key(&NotificationGroupFacts {
        kind: &notification.r#type,
        sender_user_id: &notification.sender_user_id,
        data: &notification.data,
        details: &notification.details,
    });
    notification
}

pub(super) fn notification_v1_list_item(
    row: NotificationV1RowOutput,
) -> NotificationListItemOutput {
    let details = json!({
        "worldId": row.world_id,
        "worldName": row.world_name,
        "imageUrl": row.image_url,
        "inviteMessage": row.invite_message,
        "requestMessage": row.request_message,
        "responseMessage": row.response_message,
    });
    with_group_key(NotificationListItemOutput {
        id: row.id,
        version: 1,
        created_at: row.created_at.clone(),
        cursor_created_at: vrcx_0_core::time::notification_cursor_created_at(&row.created_at),
        created_at_legacy: row.created_at,
        updated_at: String::new(),
        expires_at: String::new(),
        r#type: row.r#type,
        // 兜底值。真实列值由 `KeyedNotification::from_projection` 覆盖；
        // 待办查询不走那条路径，但它只放 VRChat 自己的类型，星遇行进不来。
        source: "vrchat".into(),
        event_kind: String::new(),
        link: String::new(),
        link_text: String::new(),
        message: row.message,
        title: String::new(),
        image_url: row.image_url,
        seen: row.seen == 1,
        sender_user_id: row.sender_user_id,
        sender_username: row.sender_username,
        receiver_user_id: row.receiver_user_id,
        data: json!({}),
        responses: json!([]),
        details,
        location: row.location,
        expired: row.expired == 1,
        group_key: None,
    })
}

pub(super) fn notification_v2_list_item(
    row: NotificationV2RowOutput,
    now: DateTime<Utc>,
) -> NotificationListItemOutput {
    let expires_at = row.expires_at;
    let expired = notification_expires_at_expired(&expires_at, now);
    let data = parse_json_value(&Value::String(row.data), json!({}));
    let responses = parse_json_value(&Value::String(row.responses), json!([]));
    let details = parse_json_value(&Value::String(row.details), json!({}));
    with_group_key(NotificationListItemOutput {
        id: row.id,
        version: 2,
        created_at: row.created_at.clone(),
        cursor_created_at: vrcx_0_core::time::notification_cursor_created_at(&row.created_at),
        created_at_legacy: row.created_at,
        updated_at: row.updated_at,
        expires_at,
        r#type: row.r#type,
        // 兜底值，同上：列表查询由 `from_projection` 覆盖成真实列值。
        source: "vrchat".into(),
        event_kind: String::new(),
        link: row.link,
        link_text: row.link_text,
        message: row.message,
        title: row.title,
        image_url: row.image_url,
        seen: row.seen == 1,
        sender_user_id: row.sender_user_id,
        sender_username: row.sender_username,
        receiver_user_id: String::new(),
        data: if data.is_object() { data } else { json!({}) },
        responses: if responses.is_array() {
            responses
        } else {
            json!([])
        },
        details: if details.is_object() {
            details
        } else {
            json!({})
        },
        location: String::new(),
        expired,
        group_key: None,
    })
}

// List-only projection: shared columns also drive writes and pending's fixed slices.
fn notification_list_select_sql(
    table: &str,
    columns: &[&str],
    where_sql: &str,
    limit: bool,
    after: bool,
) -> String {
    let columns = [columns, &["created_at_ms", "source", "event_kind"]].concat();
    let join = if where_sql.is_empty() {
        " WHERE "
    } else {
        " AND "
    };
    let mut where_sql = format!("{where_sql}{join}{}", notification_valid_key_sql());
    // An invalid winning version is excluded, not replaced by an older stored version.
    // Only invalid higher versions are blocked here; preserve existing valid-row source/search rules.
    let higher_tables = if let Some(prefix) = table.strip_suffix("_app_notification_log") {
        vec![
            format!("{prefix}_notifications"),
            format!("{prefix}_notifications_v2"),
        ]
    } else if let Some(prefix) = table.strip_suffix("_notifications") {
        vec![format!("{prefix}_notifications_v2")]
    } else {
        Vec::new()
    };
    let higher_valid_key =
        notification_valid_key_sql().replace("created_at_ms", "higher.created_at_ms");
    for higher_table in higher_tables {
        where_sql.push_str(&format!(" AND NOT EXISTS (SELECT 1 FROM {higher_table} higher WHERE higher.id = {table}.id AND NOT {higher_valid_key})"));
    }
    notification_ordered_select_sql(table, &columns, &where_sql, limit, after)
}

pub(super) fn notification_db_key(row: &[Value], index: usize) -> Result<i64, Error> {
    row.get(index).and_then(Value::as_i64).ok_or_else(|| {
        Error::Database(format!(
            "notification created_at_ms column {index} must be a non-NULL stored integer"
        ))
    })
}

pub(super) fn notification_db_cursor(created_at_ms: i64) -> Result<String, Error> {
    if !(vrcx_0_core::time::NOTIFICATION_CURSOR_MIN_MS
        ..=vrcx_0_core::time::NOTIFICATION_CURSOR_MAX_MS)
        .contains(&created_at_ms)
    {
        return Err(Error::Database(
            "notification created_at_ms is outside the cursor timestamp range".into(),
        ));
    }
    let date = DateTime::<Utc>::from_timestamp_millis(created_at_ms).ok_or_else(|| {
        Error::Database("notification created_at_ms is outside the cursor timestamp range".into())
    })?;
    let cursor = vrcx_0_core::time::iso_millis(date);
    if super::parse_notification_epoch_ms(&cursor) != Some(created_at_ms) {
        return Err(Error::Database(
            "notification created_at_ms cannot round-trip through an RFC3339 cursor".into(),
        ));
    }
    Ok(cursor)
}

struct KeyedNotification {
    created_at_ms: i64,
    item: NotificationListItemOutput,
}

impl KeyedNotification {
    fn from_projection(
        row: &[Value],
        base_columns: usize,
        mut item: NotificationListItemOutput,
    ) -> Result<Self, Error> {
        let created_at_ms = notification_db_key(row, base_columns)?;
        item.cursor_created_at = notification_db_cursor(created_at_ms)?;
        item.source = strict_row_string(row, base_columns + 1)?;
        item.event_kind = strict_row_string(row, base_columns + 2)?;
        Ok(Self {
            created_at_ms,
            item,
        })
    }
}

fn notification_push_dedup(
    deduped: &mut HashMap<String, KeyedNotification>,
    notification: KeyedNotification,
) {
    if notification.item.id.trim().is_empty() {
        return;
    }
    let should_replace = deduped
        .get(&notification.item.id)
        .map(|existing| notification.item.version >= existing.item.version)
        .unwrap_or(true);
    if should_replace {
        deduped.insert(notification.item.id.clone(), notification);
    }
}

pub fn notification_rows_query(
    db: &DatabaseService,
    query: NotificationRowsQueryInput,
) -> Result<NotificationRowsOutput, Error> {
    let user_id = normalize_text(&query.user_id);
    if user_id.is_empty() {
        return Ok(NotificationRowsOutput {
            v1_rows: Vec::new(),
            v2_rows: Vec::new(),
            unseen_v2_rows: Vec::new(),
        });
    }

    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let limit = if query.per_table_limit > 0 {
        query.per_table_limit
    } else {
        500
    };
    let NotificationTypeFilter {
        where_sql,
        mut params,
    } = build_type_filter(&query.filters);
    params.insert("@limit".into(), Value::from(limit));

    let v1_rows = db
        .execute(
            &notification_select_sql(
                &format!("{user_prefix}_notifications"),
                NOTIFICATION_V1_COLUMNS,
                &where_sql,
                true,
            ),
            &params,
        )?
        .into_iter()
        .map(|row| notification_v1_from_row(&row))
        .collect::<Result<Vec<_>, _>>()?;
    let v2_rows = db
        .execute(
            &notification_select_sql(
                &format!("{user_prefix}_notifications_v2"),
                NOTIFICATION_V2_COLUMNS,
                &where_sql,
                true,
            ),
            &params,
        )?
        .into_iter()
        .map(|row| notification_v2_from_row(&row))
        .collect::<Result<Vec<_>, _>>()?;
    let unseen_v2_rows = if query.include_unseen {
        db.execute(
            &notification_unseen_v2_select_sql(&format!("{user_prefix}_notifications_v2")),
            &ParamsBuilder::new().set("now", now_iso()).build(),
        )?
        .into_iter()
        .map(|row| notification_v2_from_row(&row))
        .collect::<Result<Vec<_>, _>>()?
    } else {
        Vec::new()
    };

    Ok(NotificationRowsOutput {
        v1_rows,
        v2_rows,
        unseen_v2_rows,
    })
}

/// v2 表里那些**不算「需要玩家处理」**的行的 id 前缀。
///
/// v1 表用 `type = 'friendRequest'` 只认好友请求，v2 表却此前不设任何过滤，
/// 于是任何写进 v2 的未读行都会点亮托盘。站外提醒（星遇同频）属于「读一眼
/// 就好」的信息，不是待办，不该把托盘图标变成常亮的状态灯。
pub const UNSEEN_ACTION_EXCLUDED_ID_PREFIXES: &[&str] =
    &[VRCC_NOTIFICATION_SOURCE.id_prefixes.notice];

pub fn notification_has_unseen_action_required(
    db: &DatabaseService,
    user_id: impl AsRef<str>,
) -> Result<bool, Error> {
    notification_has_unseen_action_required_excluding(
        db,
        user_id,
        UNSEEN_ACTION_EXCLUDED_ID_PREFIXES,
    )
}

/// 与 [`notification_has_unseen_action_required`] 相同，但由调用方决定排除
/// 哪些 id 前缀。
///
/// 排除按 **id 前缀** 而非 type：调用方不必知道表里有哪些业务类型，只需要
/// 说清哪些来源不算待办。前缀按字面匹配，不把 `_` 或 `%` 当作通配符。
/// 空字符串会被丢弃，避免排除所有行、把托盘永久关死。
pub fn notification_has_unseen_action_required_excluding(
    db: &DatabaseService,
    user_id: impl AsRef<str>,
    excluded_id_prefixes: &[&str],
) -> Result<bool, Error> {
    let user_id = normalize_text(user_id.as_ref());
    if user_id.is_empty() {
        return Ok(false);
    }

    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;

    let mut params = ParamsBuilder::new().set("now", now_iso());
    let mut exclusion_clause = String::new();
    for (index, prefix) in excluded_id_prefixes
        .iter()
        .filter(|prefix| !prefix.is_empty())
        .enumerate()
    {
        // 每个前缀各占一个绑定参数，前缀本身永远不进 SQL 文本。
        exclusion_clause.push_str(&format!(
            " AND substr(id, 1, length(@excluded{index})) <> @excluded{index}"
        ));
        params = params.set(&format!("excluded{index}"), *prefix);
    }

    let sql = format!(
        "SELECT EXISTS(\
            SELECT 1 FROM {user_prefix}_notifications \
            WHERE type = 'friendRequest' AND COALESCE(seen, 0) = 0 AND COALESCE(expired, 0) = 0 \
            UNION ALL \
            SELECT 1 FROM {user_prefix}_notifications_v2 \
            WHERE COALESCE(seen, 0) = 0 AND (expires_at IS NULL OR expires_at = '' OR expires_at > @now){exclusion_clause}\
        )"
    );

    let rows = db.execute(&sql, &params.build())?;
    rows.first()
        .map(|row| strict_row_i64(row, 0).map(|value| value != 0))
        .transpose()
        .map(|value| value.unwrap_or(false))
}

fn append_notification_condition(where_sql: &mut String, condition: &str) {
    where_sql.push_str(if where_sql.is_empty() {
        " WHERE "
    } else {
        " AND "
    });
    where_sql.push_str(condition);
}

/// 来源与事件条件。两者都与游标、搜索拼进同一个 WHERE，都在 LIMIT 之前生效。
///
/// `vrcc_kinds` 与 `vrcc_other` 取并集：命中任一即算匹配，所以两个条件 OR 进同一
/// 括号。「其他」用 `NOT IN 已知种类` 表达，将来上游新增的事件值自动落进这里。
fn append_notification_dimensions(
    where_sql: &mut String,
    params: &mut DbParams,
    query: &NotificationListQueryInput,
) {
    if !query.source.is_empty() {
        params.insert("@source".into(), Value::String(query.source.clone()));
        append_notification_condition(where_sql, "source = @source");
    }
    let kinds = query
        .vrcc_kinds
        .iter()
        .filter(|kind| !kind.trim().is_empty())
        .enumerate()
        .map(|(index, kind)| {
            let key = format!("@notification_event_kind_{index}");
            params.insert(key.clone(), Value::String(kind.clone()));
            key
        })
        .collect::<Vec<_>>();
    let mut clauses = Vec::new();
    if !kinds.is_empty() {
        clauses.push(format!("event_kind IN ({})", kinds.join(", ")));
    }
    if query.vrcc_other {
        let known = VRCC_NOTIFICATION_SOURCE
            .kinds
            .iter()
            .map(|kind| kind.to_string())
            .collect::<Vec<_>>();
        let known = add_list_params(params, &known, "known_notification_event_kind");
        clauses.push(format!("event_kind NOT IN ({})", known.join(", ")));
    }
    if !clauses.is_empty() {
        append_notification_condition(where_sql, &format!("({})", clauses.join(" OR ")));
    }
}

fn query_notification_list(
    db: &DatabaseService,
    query: NotificationListQueryInput,
) -> Result<Vec<NotificationListItemOutput>, Error> {
    if !matches!(query.source.as_str(), "" | "vrchat" | "vrcc") {
        return Err(Error::InvalidData("unknown notification source".into()));
    }
    if query.source != VRCC_NOTIFICATION_SOURCE.source
        && (query.vrcc_other || !query.vrcc_kinds.is_empty())
    {
        return Err(Error::InvalidData(
            "notification event kinds require the vrcc source".into(),
        ));
    }
    let after = !query.after_created_at.trim().is_empty();
    let has_after = after || !query.after_id.trim().is_empty();
    let has_before =
        !query.before_created_at.trim().is_empty() || !query.before_id.trim().is_empty();
    if has_after && has_before {
        return Err(Error::InvalidData(
            "notification after and before cursors cannot be combined".into(),
        ));
    }
    if has_after && !after {
        return Err(Error::InvalidData(
            "notification after_id requires after_created_at".into(),
        ));
    }
    if (after || !query.before_created_at.trim().is_empty()) && query.include_unseen {
        return Err(Error::InvalidData(
            "notification before or after cursor cannot include unseen expansion".into(),
        ));
    }
    let cursor_text = if after {
        query.after_created_at.trim()
    } else {
        query.before_created_at.trim()
    };
    let cursor_ms = if cursor_text.is_empty() {
        if !query.before_id.trim().is_empty() {
            return Err(Error::InvalidData(
                "notification before_id requires before_created_at".into(),
            ));
        }
        None
    } else {
        Some(
            super::parse_notification_epoch_ms(cursor_text).ok_or_else(|| {
                Error::InvalidData("notification cursor requires a valid RFC3339 timestamp".into())
            })?,
        )
    };
    let user_id = normalize_text(&query.user_id);
    if user_id.is_empty() {
        return Ok(Vec::new());
    }

    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let per_table_limit = if query.per_table_limit > 0 {
        query.per_table_limit
    } else {
        500
    };
    let final_limit = if query.limit > 0 { query.limit } else { 500 };
    // 每表候选窗口必须覆盖最终页，避免单表有更多记录却返回短页伪终止。
    if per_table_limit < final_limit {
        return Err(Error::InvalidData(format!(
            "notification resolved perTableLimit ({per_table_limit}) must be at least finalLimit ({final_limit})"
        )));
    }
    let search = normalize_text(&query.search);
    let now = Utc::now();

    let v1_search_columns = [
        "type",
        "sender_username",
        "sender_user_id",
        "message",
        "world_id",
        "world_name",
        "invite_message",
        "request_message",
        "response_message",
    ];
    let v2_search_columns = [
        "type",
        "sender_username",
        "sender_user_id",
        "title",
        "message",
        "link_text",
    ];
    let json_search_fields = [
        ("details", "worldName"),
        ("details", "worldId"),
        ("details", "inviteMessage"),
        ("details", "requestMessage"),
        ("details", "responseMessage"),
        ("data", "groupName"),
    ]
    .map(|(column, key)| notification_json_search_field(column, key));
    let v2_search_columns = v2_search_columns
        .into_iter()
        .chain(json_search_fields.iter().map(String::as_str))
        .collect::<Vec<_>>();
    // 三张表都在 SQL 限页前应用游标；after 必须 ASC 取紧邻页，不能从最新扫描。
    let cursor = cursor_ms.map(|ms| {
        (
            ms,
            if after {
                query.after_id.as_str()
            } else {
                query.before_id.as_str()
            },
            after,
        )
    });
    let (mut v1_where_sql, mut v1_params) =
        notification_filter_params(&query.filters, &search, &v1_search_columns, cursor);
    let (mut v2_where_sql, mut v2_params) =
        notification_filter_params(&query.filters, &search, &v2_search_columns, cursor);
    let (mut app_where_sql, mut app_params) = notification_filter_params(
        &query.filters,
        &search,
        &["type", "subject_id", "subject_name"],
        cursor,
    );
    for (where_sql, params) in [
        (&mut v1_where_sql, &mut v1_params),
        (&mut v2_where_sql, &mut v2_params),
        (&mut app_where_sql, &mut app_params),
    ] {
        append_notification_dimensions(where_sql, params, &query);
    }
    v1_params.insert("@limit".into(), Value::from(per_table_limit));
    v2_params.insert("@limit".into(), Value::from(per_table_limit));
    app_params.insert("@limit".into(), Value::from(per_table_limit));

    let v1_rows = db
        .execute(
            &notification_list_select_sql(
                &format!("{user_prefix}_notifications"),
                NOTIFICATION_V1_COLUMNS,
                &v1_where_sql,
                true,
                after,
            ),
            &v1_params,
        )?
        .into_iter()
        .map(|row| {
            KeyedNotification::from_projection(
                &row,
                NOTIFICATION_V1_COLUMNS.len(),
                notification_v1_list_item(notification_v1_from_row(&row)?),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let v2_rows = db
        .execute(
            &notification_list_select_sql(
                &format!("{user_prefix}_notifications_v2"),
                NOTIFICATION_V2_COLUMNS,
                &v2_where_sql,
                true,
                after,
            ),
            &v2_params,
        )?
        .into_iter()
        .map(|row| {
            KeyedNotification::from_projection(
                &row,
                NOTIFICATION_V2_COLUMNS.len(),
                notification_v2_list_item(notification_v2_from_row(&row)?, now),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let unseen_v2_rows = if query.include_unseen {
        // 未读扩展没有历史游标/每表限页，但必须使用与主查询相同的搜索合同。
        let (mut where_sql, mut params) =
            notification_filter_params(&query.filters, &search, &v2_search_columns, None);
        append_notification_dimensions(&mut where_sql, &mut params, &query);
        let join = if where_sql.is_empty() {
            " WHERE "
        } else {
            " AND "
        };
        let where_sql = format!(
            "{where_sql}{join}seen = 0 AND (expires_at IS NULL OR expires_at = '' OR expires_at > @now)"
        );
        params.insert("@now".into(), Value::String(now_iso()));
        db.execute(
            &notification_list_select_sql(
                &format!("{user_prefix}_notifications_v2"),
                NOTIFICATION_V2_COLUMNS,
                &where_sql,
                false,
                false,
            ),
            &params,
        )?
        .into_iter()
        .map(|row| {
            KeyedNotification::from_projection(
                &row,
                NOTIFICATION_V2_COLUMNS.len(),
                notification_v2_list_item(notification_v2_from_row(&row)?, now),
            )
        })
        .collect::<Result<Vec<_>, _>>()?
    } else {
        Vec::new()
    };

    let app_rows = db
        .execute(
            &notification_list_select_sql(
                &format!("{user_prefix}_app_notification_log"),
                APP_NOTIFICATION_COLUMNS,
                &app_where_sql,
                true,
                after,
            ),
            &app_params,
        )?
        .into_iter()
        .map(|row| {
            KeyedNotification::from_projection(
                &row,
                APP_NOTIFICATION_COLUMNS.len(),
                app_notification_from_row(&row)?.list_item(),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;

    let mut deduped = HashMap::new();
    for row in app_rows
        .into_iter()
        .chain(v1_rows)
        .chain(v2_rows)
        .chain(unseen_v2_rows)
    {
        notification_push_dedup(&mut deduped, row);
    }

    let mut notifications = deduped.into_values().collect::<Vec<_>>();
    notifications.sort_by(|left, right| {
        right
            .created_at_ms
            .cmp(&left.created_at_ms)
            .then_with(|| right.item.id.cmp(&left.item.id))
    });
    if after {
        // 已倒序合并，最近游标的是尾部；先保留紧邻的 limit 行再倒序返回。
        let remove = notifications.len().saturating_sub(final_limit as usize);
        notifications.drain(..remove);
    } else {
        notifications.truncate(final_limit as usize);
    }
    Ok(notifications
        .into_iter()
        .map(|notification| notification.item)
        .collect())
}

pub fn notification_list_query(
    db: &DatabaseService,
    query: NotificationListQueryInput,
) -> Result<Vec<NotificationListItemOutput>, Error> {
    query_notification_list(db, query)
}

fn app_notification_from_row(row: &[Value]) -> Result<AppNotification, Error> {
    Ok(AppNotification {
        id: strict_row_string(row, 0)?,
        created_at: strict_row_string(row, 1)?,
        r#type: strict_row_string(row, 2)?,
        subject_id: strict_row_string(row, 3)?,
        subject_name: strict_row_string(row, 4)?,
        image_url: strict_row_string(row, 5)?,
        message_key: strict_row_string(row, 6)?,
        message_params: serde_json::from_str(&strict_row_string(row, 7)?).unwrap_or_default(),
    })
}

pub(super) fn notification_v1_from_row(row: &[Value]) -> Result<NotificationV1RowOutput, Error> {
    Ok(NotificationV1RowOutput {
        id: strict_row_string(row, 0)?,
        created_at: strict_row_string(row, 1)?,
        r#type: strict_row_string(row, 2)?,
        sender_user_id: strict_row_string(row, 3)?,
        sender_username: strict_row_string(row, 4)?,
        receiver_user_id: strict_row_string(row, 5)?,
        message: strict_row_string(row, 6)?,
        world_id: strict_row_string(row, 7)?,
        world_name: strict_row_string(row, 8)?,
        image_url: strict_row_string(row, 9)?,
        invite_message: strict_row_string(row, 10)?,
        request_message: strict_row_string(row, 11)?,
        response_message: strict_row_string(row, 12)?,
        location: strict_row_string(row, 13)?,
        expired: strict_row_i64(row, 14)?,
        seen: strict_row_i64(row, 15)?,
    })
}
pub(super) fn notification_v2_from_row(row: &[Value]) -> Result<NotificationV2RowOutput, Error> {
    Ok(NotificationV2RowOutput {
        id: strict_row_string(row, 0)?,
        created_at: strict_row_string(row, 1)?,
        updated_at: strict_row_string(row, 2)?,
        expires_at: strict_row_string(row, 3)?,
        r#type: strict_row_string(row, 4)?,
        link: strict_row_string(row, 5)?,
        link_text: strict_row_string(row, 6)?,
        message: strict_row_string(row, 7)?,
        title: strict_row_string(row, 8)?,
        image_url: strict_row_string(row, 9)?,
        seen: strict_row_i64(row, 10)?,
        sender_user_id: strict_row_string(row, 11)?,
        sender_username: strict_row_string(row, 12)?,
        data: strict_row_string(row, 13)?,
        responses: strict_row_string(row, 14)?,
        details: strict_row_string(row, 15)?,
    })
}
struct NotificationTypeFilter {
    where_sql: String,
    params: DbParams,
}

fn build_type_filter(filters: &[String]) -> NotificationTypeFilter {
    let mut params = HashMap::new();
    let filters = filters
        .iter()
        .map(normalize_text)
        .filter(|value| !value.is_empty())
        .collect::<Vec<_>>();
    if filters.is_empty() {
        return NotificationTypeFilter {
            where_sql: String::new(),
            params,
        };
    }
    let mut placeholders = Vec::with_capacity(filters.len());
    for (index, filter) in filters.into_iter().enumerate() {
        let key = format!("@type_{index}");
        params.insert(key.clone(), Value::String(filter));
        placeholders.push(key);
    }
    NotificationTypeFilter {
        where_sql: format!(" WHERE type IN ({})", placeholders.join(", ")),
        params,
    }
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use serde_json::json;

    use super::*;

    fn v1_row() -> NotificationV1RowOutput {
        NotificationV1RowOutput {
            id: "notif_v1".into(),
            created_at: "2026-06-22T10:30:00Z".into(),
            r#type: "friendRequest".into(),
            sender_user_id: "usr_sender".into(),
            sender_username: "Sender Name".into(),
            receiver_user_id: "usr_receiver".into(),
            message: "Let's be friends".into(),
            world_id: "wrld_invite".into(),
            world_name: "Invite World".into(),
            image_url: "https://images.example/world.png".into(),
            invite_message: "Join here".into(),
            request_message: "Can I join?".into(),
            response_message: "Accepted".into(),
            location: "wrld_invite:12345".into(),
            expired: 1,
            seen: 1,
        }
    }

    fn v2_row() -> NotificationV2RowOutput {
        NotificationV2RowOutput {
            id: "notif_v2".into(),
            created_at: "2026-06-22T11:00:00Z".into(),
            updated_at: "2026-06-22T11:01:00Z".into(),
            expires_at: "2026-06-23T11:00:00Z".into(),
            r#type: "invite".into(),
            link: "https://vrchat.com/home/world/wrld_2".into(),
            link_text: "Open World".into(),
            message: "Meet at the portal".into(),
            title: "World Invite".into(),
            image_url: "https://images.example/invite.png".into(),
            seen: 1,
            sender_user_id: "usr_sender_v2".into(),
            sender_username: "Sender Two".into(),
            data: r#"{"groupName":"Group Alpha"}"#.into(),
            responses: r#"[{"responseType":"accept"}]"#.into(),
            details: r#"{"worldId":"wrld_2","worldName":"Second World"}"#.into(),
        }
    }

    #[test]
    fn database_key_decode_and_cursor_are_strict_and_round_trip() {
        for value in [Value::Null, json!("123"), json!(1.5), json!(true)] {
            assert!(notification_db_key(&[value], 0).is_err());
        }
        assert!(notification_db_key(&[], 0).is_err());
        for key in [
            -62_167_219_200_000,
            -1,
            0,
            1,
            1_775_260_800_123,
            253_402_300_799_999,
        ] {
            assert_eq!(notification_db_key(&[json!(key)], 0).unwrap(), key);
            let cursor = notification_db_cursor(key).unwrap();
            assert_eq!(
                super::super::parse_notification_epoch_ms(&cursor),
                Some(key)
            );
        }
        assert!(notification_db_cursor(i64::MAX).is_err());
        assert!(notification_db_cursor(i64::MIN).is_err());
        assert!(notification_db_cursor(-62_167_219_200_001).is_err());
        assert!(notification_db_cursor(253_402_300_800_000).is_err());
        // Chrono supports expanded years, but RFC3339 cursors do not.
        let expanded = Utc
            .with_ymd_and_hms(10000, 1, 1, 0, 0, 0)
            .unwrap()
            .timestamp_millis();
        assert!(notification_db_cursor(expanded).is_err());
    }

    #[test]
    fn parses_notification_dates_and_expiration_boundaries() {
        let now = Utc.with_ymd_and_hms(2026, 6, 22, 10, 30, 0).unwrap();

        assert_eq!(
            notification_date_millis("2026-06-22T10:30:00Z"),
            1_782_124_200_000
        );
        assert_eq!(notification_date_millis("not-a-date"), 0);
        assert!(notification_expires_at_expired("2026-06-22T10:30:00Z", now));
        assert!(!notification_expires_at_expired(
            "2026-06-22T10:30:01Z",
            now
        ));
        assert!(!notification_expires_at_expired("", now));
        assert!(!notification_expires_at_expired("not-a-date", now));
    }

    #[test]
    fn maps_v1_rows_to_legacy_notification_list_items() {
        let item = notification_v1_list_item(v1_row());

        assert_eq!(item.id, "notif_v1");
        assert_eq!(item.version, 1);
        assert_eq!(item.created_at, "2026-06-22T10:30:00Z");
        assert_eq!(item.created_at_legacy, "2026-06-22T10:30:00Z");
        assert_eq!(item.r#type, "friendRequest");
        assert_eq!(item.message, "Let's be friends");
        assert!(item.seen);
        assert_eq!(item.sender_user_id, "usr_sender");
        assert_eq!(item.sender_username, "Sender Name");
        assert_eq!(item.receiver_user_id, "usr_receiver");
        assert!(item.data.as_object().unwrap().is_empty());
        assert_eq!(item.responses, json!([]));
        assert_eq!(item.details["worldId"], "wrld_invite");
        assert_eq!(item.details["worldName"], "Invite World");
        assert_eq!(item.details["inviteMessage"], "Join here");
        assert!(item.expired);
    }

    #[test]
    fn maps_v2_rows_to_notification_list_items_and_sanitizes_json_shapes() {
        let now = Utc.with_ymd_and_hms(2026, 6, 22, 12, 0, 0).unwrap();
        let item = notification_v2_list_item(v2_row(), now);

        assert_eq!(item.id, "notif_v2");
        assert_eq!(item.version, 2);
        assert_eq!(item.updated_at, "2026-06-22T11:01:00Z");
        assert_eq!(item.expires_at, "2026-06-23T11:00:00Z");
        assert_eq!(item.r#type, "invite");
        assert_eq!(item.link_text, "Open World");
        assert!(item.seen);
        assert!(item.receiver_user_id.is_empty());
        assert_eq!(item.data["groupName"], "Group Alpha");
        assert_eq!(item.responses[0]["responseType"], "accept");
        assert_eq!(item.details["worldName"], "Second World");
        assert!(!item.expired);

        let dirty_item = notification_v2_list_item(
            NotificationV2RowOutput {
                data: "[]".into(),
                responses: "{}".into(),
                details: "not-json".into(),
                expires_at: "2026-06-22T10:00:00Z".into(),
                ..v2_row()
            },
            now,
        );

        assert!(dirty_item.data.as_object().unwrap().is_empty());
        assert_eq!(dirty_item.responses, json!([]));
        assert!(dirty_item.details.as_object().unwrap().is_empty());
        assert!(dirty_item.expired);
    }
}
