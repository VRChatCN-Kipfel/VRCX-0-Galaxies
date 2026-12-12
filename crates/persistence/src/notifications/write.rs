use serde_json::Value;

use crate::common::{
    affected_count, bool_field, delete_by_key_sql, insert_or_ignore_sql, insert_or_replace_sql,
    json_string, normalize_text, now_iso, object_field, object_field_bool, object_field_json,
    object_field_optional_string, object_field_string, update_by_key_sql, DbParams, DbWriteTarget,
    ParamsBuilder,
};
use crate::database::{DatabaseService, DatabaseWriteTransaction};
use crate::realtime::{ensure_realtime_tables, normalize_user_table_prefix};
use crate::Error;
use vrcx_0_contracts::notifications::AppNotification;
use vrcx_0_contracts::realtime::{NotificationExpiration, NotificationV2Update};
use vrcx_0_contracts::vrcc_notification_source::VRCC_NOTIFICATION_SOURCE;
use vrcx_0_core::json::JsonExt;
use vrcx_0_core::text::first_non_empty;

use super::schema::{NOTIFICATION_V1_COLUMNS, NOTIFICATION_V2_COLUMNS};

pub fn notification_add_v1(
    db: &DatabaseService,
    user_id: String,
    notification: Value,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    write_notification_v1(
        db,
        &user_prefix,
        notification_v1_params(&notification, false)?,
        false,
    )
}

fn notification_v1_params(notification: &Value, force_active: bool) -> Result<DbParams, Error> {
    let id = normalize_text(object_field_string(notification, &["id"]));
    let created_at = object_field_string(notification, &["created_at", "createdAt"]);
    let notification_type = object_field_string(notification, &["type"]);
    if id.is_empty() || created_at.is_empty() || notification_type.is_empty() {
        return Err(Error::Custom(
            "Notification is missing required field".into(),
        ));
    }

    let details = object_field(notification, "details").unwrap_or(&Value::Null);
    let image_url = object_field_string(notification, &["imageUrl"]);
    let detail_image_url = object_field_string(details, &["imageUrl"]);
    let expired = !force_active && object_field_bool(notification, "$isExpired");
    let seen = object_field_bool(notification, "seen") || expired;
    Ok(ParamsBuilder::new()
        .set("id", id)
        .set("created_at_ms", super::notification_epoch_ms(&created_at))
        .set("created_at", created_at)
        .set("type", notification_type)
        .set(
            "sender_user_id",
            object_field_string(notification, &["senderUserId"]),
        )
        .set(
            "sender_username",
            object_field_string(notification, &["senderUsername"]),
        )
        .set(
            "receiver_user_id",
            object_field_string(notification, &["receiverUserId"]),
        )
        .set("message", object_field_string(notification, &["message"]))
        .set("world_id", object_field_string(details, &["worldId"]))
        .set("world_name", object_field_string(details, &["worldName"]))
        .set(
            "image_url",
            if detail_image_url.is_empty() {
                image_url
            } else {
                detail_image_url
            },
        )
        .set(
            "invite_message",
            object_field_string(details, &["inviteMessage"]),
        )
        .set(
            "request_message",
            object_field_string(details, &["requestMessage"]),
        )
        .set(
            "response_message",
            object_field_string(details, &["responseMessage"]),
        )
        .set("location", object_field_string(notification, &["location"]))
        .set("expired", if expired { 1 } else { 0 })
        .set("seen", if seen { 1 } else { 0 })
        .build())
}

fn write_notification_v1(
    target: &impl DbWriteTarget,
    user_prefix: &str,
    params: DbParams,
    replace: bool,
) -> Result<(), Error> {
    let table = format!("{user_prefix}_notifications");
    let columns = [NOTIFICATION_V1_COLUMNS, &["created_at_ms"]].concat();
    let sql = if replace {
        let insert =
            insert_or_replace_sql(&table, &columns).replacen("INSERT OR REPLACE", "INSERT", 1);
        let updates = columns
            .iter()
            .filter(|column| **column != "id" && **column != "seen")
            .map(|column| format!("{column} = excluded.{column}"))
            .chain(std::iter::once(format!(
                "seen = MAX({table}.seen, excluded.seen)"
            )))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{insert} ON CONFLICT(id) DO UPDATE SET {updates}")
    } else {
        insert_or_ignore_sql(&table, &columns)
    };
    target.execute_non_query(&sql, &params)?;
    Ok(())
}

pub fn notification_friend_requests_sync(
    db: &DatabaseService,
    user_id: String,
    visible: Vec<Value>,
    visible_complete: bool,
    hidden: Vec<Value>,
    hidden_complete: bool,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let visible = visible
        .iter()
        .map(|notification| notification_v1_params(notification, true))
        .collect::<Result<Vec<_>, _>>()?;
    let hidden = hidden
        .iter()
        .map(|notification| notification_v1_params(notification, true))
        .collect::<Result<Vec<_>, _>>()?;
    let table = format!("{user_prefix}_notifications");

    db.write_transaction(|tx| {
        if visible_complete {
            tx.execute_non_query(
                &format!("UPDATE {table} SET expired = 1 WHERE type = @type"),
                &ParamsBuilder::new().set("type", "friendRequest").build(),
            )?;
        }
        if hidden_complete {
            tx.execute_non_query(
                &format!("UPDATE {table} SET expired = 1 WHERE type = @type"),
                &ParamsBuilder::new()
                    .set("type", "ignoredFriendRequest")
                    .build(),
            )?;
        }
        for params in visible.into_iter().chain(hidden) {
            write_notification_v1(tx, &user_prefix, params, true)?;
        }
        Ok(())
    })
}

/// 行来源与事件种类。`type` 是唯一判据：写 `vrcc.notice` 的行必然来自星遇，
/// 不再要求载荷重复声明 `source`——漏一个字段会让整行落进错误的来源。
///
/// 缺 `type` 时返回空来源，`ON CONFLICT` 据此保留库里已有的来源，不覆盖。
fn notification_metadata(notification: &Value) -> (&'static str, &str) {
    let Some(row_type) = notification
        .get("type")
        .filter(|row_type| !row_type.is_null())
    else {
        return ("", "");
    };
    if row_type.as_str() != Some(VRCC_NOTIFICATION_SOURCE.notice_type) {
        return ("vrchat", "");
    }
    // 落库前统一去掉首尾空白：筛选按事件种类精确匹配，带空白的值会落进「其他」。
    let kind = notification
        .get("eventKind")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|kind| !kind.is_empty())
        .unwrap_or_default();
    (VRCC_NOTIFICATION_SOURCE.source, kind)
}

/// 缺 `type` 的写入保留已有来源，其余情况以新值为准。
fn notification_source_update(table: &str) -> String {
    format!("CASE WHEN excluded.source = '' THEN {table}.source ELSE excluded.source END")
}

/// `recent` 比 `poll` 多带 URL，所以星遇行按对象合并 `details`；
/// 其余来源的行仍整体替换。
fn notification_details_update(table: &str) -> String {
    format!(
        "CASE WHEN excluded.source = '{source}' AND {table}.source = excluded.source \
         AND substr(excluded.id, 1, {prefix_len}) = '{prefix}' \
         AND json_valid({table}.details) AND json_valid(excluded.details) \
         THEN CASE WHEN json_type({table}.details) = 'object' \
                    AND json_type(excluded.details) = 'object' \
                    THEN json_patch({table}.details, excluded.details) \
                    ELSE excluded.details END \
         ELSE excluded.details END",
        source = VRCC_NOTIFICATION_SOURCE.source,
        prefix = VRCC_NOTIFICATION_SOURCE.id_prefixes.notice,
        prefix_len = VRCC_NOTIFICATION_SOURCE.id_prefixes.notice.len(),
    )
}

/// 新值没带事件种类时保留库里已有的值。
///
/// 同来源才保留：来源不同的行是另一条记录，不该继承旧种类。
/// 新写入没带来源时按同来源处理，因为来源也一并保留。
fn notification_event_kind_update(table: &str) -> String {
    format!(
        "CASE WHEN excluded.event_kind = '' \
              AND (excluded.source = '' OR {table}.source = excluded.source) \
         THEN {table}.event_kind ELSE excluded.event_kind END"
    )
}

pub fn notification_add_v2(
    db: &DatabaseService,
    user_id: String,
    notification: Value,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let id = normalize_text(object_field_string(&notification, &["id"]));
    if id.is_empty() {
        return Ok(());
    }

    let table = format!("{user_prefix}_notifications_v2");
    let (source, event_kind) = notification_metadata(&notification);
    let columns = [
        NOTIFICATION_V2_COLUMNS,
        &["created_at_ms", "source", "event_kind"],
    ]
    .concat();
    let insert = insert_or_replace_sql(&table, &columns).replacen("INSERT OR REPLACE", "INSERT", 1);
    let updates = columns
        .iter()
        .filter(|column| **column != "id" && **column != "seen")
        .map(|column| match *column {
            "details" => format!("details = {}", notification_details_update(&table)),
            "source" => format!("source = {}", notification_source_update(&table)),
            "event_kind" => format!("event_kind = {}", notification_event_kind_update(&table)),
            _ => format!("{column} = excluded.{column}"),
        })
        .chain(std::iter::once(format!(
            "seen = MAX({table}.seen, excluded.seen)"
        )))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("{insert} ON CONFLICT(id) DO UPDATE SET {updates}");
    db.execute_non_query(
        &sql,
        &ParamsBuilder::new()
            .set("id", id)
            .set("source", source)
            .set("event_kind", event_kind)
            .set(
                "created_at_ms",
                super::notification_epoch_ms(&object_field_string(
                    &notification,
                    &["createdAt", "created_at"],
                )),
            )
            .set(
                "created_at",
                object_field_optional_string(&notification, &["createdAt", "created_at"]),
            )
            .set(
                "updated_at",
                object_field_optional_string(&notification, &["updatedAt", "updated_at"]),
            )
            .set(
                "expires_at",
                object_field_optional_string(&notification, &["expiresAt", "expires_at"]),
            )
            .set(
                "type",
                object_field_optional_string(&notification, &["type"]),
            )
            .set(
                "link",
                object_field_optional_string(&notification, &["link"]),
            )
            .set(
                "link_text",
                object_field_optional_string(&notification, &["linkText", "link_text"]),
            )
            .set(
                "message",
                object_field_optional_string(&notification, &["message"]),
            )
            .set(
                "title",
                object_field_optional_string(&notification, &["title"]),
            )
            .set(
                "image_url",
                object_field_optional_string(&notification, &["imageUrl", "image_url"]),
            )
            .set(
                "seen",
                if object_field_bool(&notification, "seen") {
                    1
                } else {
                    0
                },
            )
            .set(
                "sender_user_id",
                object_field_optional_string(&notification, &["senderUserId", "sender_user_id"]),
            )
            .set(
                "sender_username",
                object_field_optional_string(&notification, &["senderUsername", "sender_username"]),
            )
            .set(
                "data",
                object_field_json(&notification, "data", Value::Object(Default::default())),
            )
            .set(
                "responses",
                object_field_json(&notification, "responses", Value::Array(Vec::new())),
            )
            .set(
                "details",
                object_field_json(&notification, "details", Value::Object(Default::default())),
            )
            .build(),
    )?;
    Ok(())
}

pub fn notification_v2_expire(
    db: &DatabaseService,
    user_id: String,
    id: String,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let id = normalize_text(id);
    if id.is_empty() {
        return Ok(());
    }
    let table = format!("{user_prefix}_notifications_v2");
    let sql = update_by_key_sql(&table, &["expires_at", "seen"], "id");
    db.execute_non_query(
        &sql,
        &ParamsBuilder::new()
            .set("id", id)
            .set("expires_at", now_iso())
            .set("seen", 1)
            .build(),
    )?;
    Ok(())
}

pub fn notification_v2_mark_seen(
    db: &DatabaseService,
    user_id: String,
    id: String,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let id = normalize_text(id);
    if id.is_empty() {
        return Ok(());
    }
    let table = format!("{user_prefix}_notifications_v2");
    let sql = update_by_key_sql(&table, &["seen"], "id");
    db.execute_non_query(
        &sql,
        &ParamsBuilder::new().set("id", id).set("seen", 1).build(),
    )?;
    Ok(())
}

/// 把某个 id 前缀下、编号不超过 `read` 的行标为已读（只认 v2 表）。
///
/// `id` 的形态是 `<prefix><数字>`（例如 `vrcc_42`）。比较用
/// `CAST(substr(...) AS INTEGER)` 而不是字符串序：`vrcc_9` 在字符串序里
/// 大于 `vrcc_10`，按数字比才是调用方要的「不超过」。
///
/// 调用方给出 `read`（外部系统的已读游标）时，本地就能跟着收敛，
/// 不必逐条判断要标哪些。
pub fn notification_mark_seen_up_to(
    db: &DatabaseService,
    user_id: String,
    id_prefix: &str,
    read: i64,
) -> Result<(), Error> {
    let user_id = normalize_text(user_id);
    let id_prefix = normalize_text(id_prefix);
    if user_id.is_empty() || id_prefix.is_empty() {
        return Ok(());
    }
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    mark_notification_seen_up_to(db, &user_prefix, &id_prefix, read).map(|_| ())
}

pub(crate) fn mark_notification_seen_up_to(
    target: &impl DbWriteTarget,
    user_prefix: &str,
    id_prefix: &str,
    read: i64,
) -> Result<u64, Error> {
    let id_prefix = normalize_text(id_prefix);
    if id_prefix.is_empty() {
        return Ok(0);
    }
    let table = format!("{user_prefix}_notifications_v2");
    // `prefix_len` 在 SQL 里出现两次（取前缀、取后缀），所以从长度算偏移，
    // 不在语句里写死前缀的字符数。
    let sql = format!(
        "UPDATE {table} SET seen = 1 \
         WHERE seen = 0 \
           AND substr(id, 1, @prefix_len) = @prefix \
           AND length(substr(id, @prefix_len + 1)) > 0 \
           AND substr(id, @prefix_len + 1) NOT GLOB '*[^0-9]*' \
           AND CAST(substr(id, @prefix_len + 1) AS INTEGER) <= @read"
    );
    target
        .execute_non_query(
            &sql,
            &ParamsBuilder::new()
                .set("prefix_len", id_prefix.chars().count() as i64)
                .set("prefix", id_prefix)
                .set("read", read)
                .build(),
        )
        .map(affected_count)
}

pub fn notification_update_expired(
    db: &DatabaseService,
    user_id: String,
    id: String,
    expired: bool,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let id = normalize_text(id);
    if id.is_empty() {
        return Ok(());
    }
    let table = format!("{user_prefix}_notifications");
    let params = ParamsBuilder::new().set("id", id);
    let (sql, params) = if expired {
        (
            update_by_key_sql(&table, &["expired", "seen"], "id"),
            params.set("expired", 1).set("seen", 1),
        )
    } else {
        (
            update_by_key_sql(&table, &["expired"], "id"),
            params.set("expired", 0),
        )
    };
    db.execute_non_query(&sql, &params.build())?;
    Ok(())
}

pub fn notification_delete(db: &DatabaseService, user_id: String, id: String) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let id = normalize_text(id);
    if id.is_empty() {
        return Ok(());
    }
    let delete_sqls = ["notifications", "notifications_v2", "app_notification_log"]
        .map(|table| delete_by_key_sql(&format!("{user_prefix}_{table}"), "id"));
    db.write_transaction(|tx| {
        for sql in &delete_sqls {
            tx.execute_non_query(sql, &ParamsBuilder::new().set("id", id.clone()).build())?;
        }
        Ok(())
    })?;
    Ok(())
}

pub fn notification_expire(db: &DatabaseService, user_id: String, id: String) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let id = normalize_text(id);
    if id.is_empty() {
        return Ok(());
    }
    let now = now_iso();
    let v1_table = format!("{user_prefix}_notifications");
    let v2_table = format!("{user_prefix}_notifications_v2");
    let expire_v1_sql = update_by_key_sql(&v1_table, &["expired", "seen"], "id");
    let expire_v2_sql = update_by_key_sql(&v2_table, &["expires_at", "seen"], "id");
    db.write_transaction(|tx| {
        tx.execute_non_query(
            &expire_v1_sql,
            &ParamsBuilder::new()
                .set("id", id.clone())
                .set("expired", 1)
                .set("seen", 1)
                .build(),
        )?;
        tx.execute_non_query(
            &expire_v2_sql,
            &ParamsBuilder::new()
                .set("id", id)
                .set("expires_at", now)
                .set("seen", 1)
                .build(),
        )?;
        Ok(())
    })?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotificationRead {
    pub id: String,
    pub version: i64,
    pub expire: bool,
}

pub fn notification_mark_read_bulk(
    db: &DatabaseService,
    user_id: String,
    reads: Vec<NotificationRead>,
) -> Result<(), Error> {
    let user_prefix = normalize_user_table_prefix(&user_id)?;
    ensure_realtime_tables(db, &user_prefix)?;
    let v1_table = format!("{user_prefix}_notifications");
    let v2_table = format!("{user_prefix}_notifications_v2");
    let v1_seen_sql = update_by_key_sql(&v1_table, &["seen"], "id");
    let v1_expire_sql = update_by_key_sql(&v1_table, &["expired", "seen"], "id");
    let v2_seen_sql = update_by_key_sql(&v2_table, &["seen"], "id");
    let v2_expire_sql = update_by_key_sql(&v2_table, &["expires_at", "seen"], "id");
    let now = now_iso();
    db.write_transaction(|tx| {
        for read in &reads {
            let id = normalize_text(&read.id);
            if id.is_empty() {
                continue;
            }
            let params = ParamsBuilder::new().set("id", id).set("seen", 1);
            let (sql, params) = match (read.version >= 2, read.expire) {
                (false, false) => (&v1_seen_sql, params),
                (false, true) => (&v1_expire_sql, params.set("expired", 1)),
                (true, false) => (&v2_seen_sql, params),
                (true, true) => (&v2_expire_sql, params.set("expires_at", now.clone())),
            };
            tx.execute_non_query(sql, &params.build())?;
        }
        Ok(())
    })?;
    Ok(())
}

pub(crate) fn insert_app_notification(
    tx: &mut DatabaseWriteTransaction<'_>,
    user_prefix: &str,
    notification: &AppNotification,
) -> Result<u64, Error> {
    if notification.id.is_empty()
        || notification.created_at.is_empty()
        || notification.r#type.is_empty()
        || notification.message_key.is_empty()
    {
        return Err(Error::InvalidData(
            "App notification requires id, createdAt, type, and messageKey.".into(),
        ));
    }
    let message_params = serde_json::to_string(&notification.message_params)
        .map_err(|error| Error::InvalidData(error.to_string()))?;
    let affected = tx.execute_non_query(
        &insert_or_ignore_sql(
            &format!("{user_prefix}_app_notification_log"),
            &[
                crate::notifications::APP_NOTIFICATION_COLUMNS,
                &["created_at_ms"],
            ]
            .concat(),
        ),
        &ParamsBuilder::new()
            .set("id", notification.id.clone())
            .set(
                "created_at_ms",
                super::notification_epoch_ms(&notification.created_at),
            )
            .set("created_at", notification.created_at.clone())
            .set("type", notification.r#type.clone())
            .set("subject_id", notification.subject_id.clone())
            .set("subject_name", notification.subject_name.clone())
            .set("image_url", notification.image_url.clone())
            .set("message_key", notification.message_key.clone())
            .set("message_params", message_params)
            .build(),
    )?;
    Ok(affected_count(affected))
}

pub(crate) fn upsert_notification_v1(
    tx: &mut DatabaseWriteTransaction<'_>,
    user_prefix: &str,
    notification: &Value,
) -> Result<u64, Error> {
    let id = notification.text_field("id");
    let created_at_snake = notification.text_field("created_at");
    let created_at_camel = notification.text_field("createdAt");
    let created_at =
        first_non_empty([created_at_snake.as_str(), created_at_camel.as_str()]).to_string();
    let notification_type = notification.text_field("type");
    if id.is_empty() || created_at.is_empty() || notification_type.is_empty() {
        return Err(Error::InvalidData(
            "Notification v1 upsert requires id, createdAt/created_at, and type.".into(),
        ));
    }
    let details = notification.get("details").unwrap_or(&Value::Null);
    let expired =
        bool_field(notification.get("$isExpired")) || bool_field(notification.get("expired"));
    let seen = bool_field(notification.get("seen")) || expired;
    tx.execute_non_query(
        &format!("INSERT OR IGNORE INTO {user_prefix}_notifications (id, created_at, created_at_ms, type, sender_user_id, sender_username, receiver_user_id, message, world_id, world_name, image_url, invite_message, request_message, response_message, location, expired, seen) VALUES (@id, @created_at, @created_at_ms, @type, @sender_user_id, @sender_username, @receiver_user_id, @message, @world_id, @world_name, @image_url, @invite_message, @request_message, @response_message, @location, @expired, @seen)"),
        &ParamsBuilder::new()
            .set("id", id)
            .set("created_at_ms", super::notification_epoch_ms(&created_at))
            .set("created_at", created_at)
            .set("type", notification_type)
            .set("sender_user_id", notification.text_field("senderUserId"))
            .set("sender_username", notification.text_field("senderUsername"))
            .set("receiver_user_id", notification.text_field("receiverUserId"))
            .set("message", notification.text_field("message"))
            .set("world_id", details.text_field("worldId"))
            .set("world_name", details.text_field("worldName"))
            .set("image_url", {
                let details_image = details.text_field("imageUrl");
                let notification_image = notification.text_field("imageUrl");
                first_non_empty([details_image.as_str(), notification_image.as_str()])
                    .to_string()
            })
            .set("invite_message", details.text_field("inviteMessage"))
            .set("request_message", details.text_field("requestMessage"))
            .set("response_message", details.text_field("responseMessage"))
            .set("location", notification.text_field("location"))
            .set("expired", if expired { 1 } else { 0 })
            .set("seen", if seen { 1 } else { 0 })
            .build(),
    )
    .map(affected_count)
}

pub(crate) fn upsert_notification_v2(
    tx: &mut DatabaseWriteTransaction<'_>,
    user_prefix: &str,
    notification: &Value,
) -> Result<u64, Error> {
    let id = notification.text_field("id");
    let created_at = notification.text_field("createdAt");
    let notification_type = notification.text_field("type");
    if id.is_empty() || created_at.is_empty() || notification_type.is_empty() {
        return Err(Error::InvalidData(
            "Notification v2 upsert requires id, createdAt, and type.".into(),
        ));
    }
    let table = format!("{user_prefix}_notifications_v2");
    let details_update = notification_details_update(&table);
    let event_kind_update = notification_event_kind_update(&table);
    let (source, event_kind) = notification_metadata(notification);
    tx.execute_non_query(
        &format!("INSERT INTO {user_prefix}_notifications_v2 (id, created_at, created_at_ms, updated_at, expires_at, type, link, link_text, message, title, image_url, seen, sender_user_id, sender_username, data, responses, details, source, event_kind) VALUES (@id, @created_at, @created_at_ms, @updated_at, @expires_at, @type, @link, @link_text, @message, @title, @image_url, @seen, @sender_user_id, @sender_username, @data, @responses, @details, @source, @event_kind) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at, created_at_ms = excluded.created_at_ms, updated_at = excluded.updated_at, expires_at = excluded.expires_at, type = excluded.type, link = excluded.link, link_text = excluded.link_text, message = excluded.message, title = excluded.title, image_url = excluded.image_url, seen = MAX({user_prefix}_notifications_v2.seen, excluded.seen), sender_user_id = excluded.sender_user_id, sender_username = excluded.sender_username, data = excluded.data, responses = excluded.responses, details = {details_update}, source = excluded.source, event_kind = {event_kind_update}"),
        &ParamsBuilder::new()
            .set("id", id)
            .set("source", source)
            .set("event_kind", event_kind)
            .set("created_at_ms", super::notification_epoch_ms(&created_at))
            .set("created_at", created_at)
            .set("updated_at", notification.text_field("updatedAt"))
            .set("expires_at", notification.text_field("expiresAt"))
            .set("type", notification_type)
            .set("link", notification.text_field("link"))
            .set("link_text", notification.text_field("linkText"))
            .set("message", notification.text_field("message"))
            .set("title", notification.text_field("title"))
            .set("image_url", notification.text_field("imageUrl"))
            .set("seen", if bool_field(notification.get("seen")) { 1 } else { 0 })
            .set("sender_user_id", notification.text_field("senderUserId"))
            .set("sender_username", notification.text_field("senderUsername"))
            .set("data", json_string(notification.get("data"), "{}"))
            .set("responses", json_string(notification.get("responses"), "[]"))
            .set("details", json_string(notification.get("details"), "{}"))
            .build(),
    )
    .map(affected_count)
}

pub(crate) fn expire_notification(
    tx: &mut DatabaseWriteTransaction<'_>,
    user_prefix: &str,
    entry: &NotificationExpiration,
) -> Result<u64, Error> {
    let id = normalize_text(&entry.id);
    if id.is_empty() {
        return Ok(0);
    }
    let mut affected = affected_count(tx.execute_non_query(
        &format!("UPDATE {user_prefix}_notifications_v2 SET expires_at = @expires_at, seen = 1 WHERE id = @id"),
        &ParamsBuilder::new()
            .set("id", id.clone())
            .set("expires_at", entry.expired_at.clone())
            .build(),
    )?);
    affected = affected.saturating_add(affected_count(tx.execute_non_query(
        &format!("UPDATE {user_prefix}_notifications SET expired = 1, seen = 1 WHERE id = @id"),
        &ParamsBuilder::new().set("id", id).build(),
    )?));
    Ok(affected)
}

pub(crate) fn update_notification_v2(
    tx: &mut DatabaseWriteTransaction<'_>,
    user_prefix: &str,
    entry: &NotificationV2Update,
) -> Result<u64, Error> {
    let id = normalize_text(&entry.id);
    let Some(updates) = entry.updates.as_object() else {
        return Ok(0);
    };
    if id.is_empty() || updates.is_empty() {
        return Ok(0);
    }

    let mut assignments = Vec::new();
    let mut params = ParamsBuilder::new().set("id", id.clone());
    for (json_key, column) in [
        ("createdAt", "created_at"),
        ("updatedAt", "updated_at"),
        ("expiresAt", "expires_at"),
        ("type", "type"),
        ("link", "link"),
        ("linkText", "link_text"),
        ("message", "message"),
        ("title", "title"),
        ("imageUrl", "image_url"),
        ("senderUserId", "sender_user_id"),
        ("senderUsername", "sender_username"),
    ] {
        if let Some(value) = updates.get(json_key) {
            assignments.push(format!("{column} = @{column}"));
            params = params.set(column, value.clone());
        }
    }
    if let Some(value) = updates.get("createdAt") {
        assignments.push("created_at_ms = @created_at_ms".to_string());
        params = params.set(
            "created_at_ms",
            super::notification_epoch_ms(value.as_str().unwrap_or("")),
        );
    }
    if let Some(value) = updates.get("seen") {
        assignments.push("seen = @seen".to_string());
        params = params.set("seen", if bool_field(Some(value)) { 1 } else { 0 });
    }
    for (json_key, column, default) in [
        ("data", "data", "{}"),
        ("responses", "responses", "[]"),
        ("details", "details", "{}"),
    ] {
        if updates.contains_key(json_key) {
            assignments.push(format!("{column} = @{column}"));
            params = params.set(column, json_string(updates.get(json_key), default));
        }
    }

    if assignments.is_empty() {
        return Ok(0);
    }
    let updated = tx.execute_non_query(
        &format!(
            "UPDATE {user_prefix}_notifications_v2 SET {} WHERE id = @id",
            assignments.join(", ")
        ),
        &params.build(),
    )?;
    if updated <= 0 {
        let mut notification = updates.clone();
        notification.insert("id".into(), Value::String(id));
        notification
            .entry("createdAt")
            .or_insert_with(|| Value::String(entry.received_at.clone()));
        notification
            .entry("created_at")
            .or_insert_with(|| Value::String(entry.received_at.clone()));
        return upsert_notification_v2(tx, user_prefix, &Value::Object(notification));
    }
    Ok(affected_count(updated))
}

pub(crate) fn mark_notification_seen(
    tx: &mut DatabaseWriteTransaction<'_>,
    user_prefix: &str,
    id: &str,
) -> Result<u64, Error> {
    let id = normalize_text(id);
    if id.is_empty() {
        return Ok(0);
    }
    tx.execute_non_query(
        &format!("UPDATE {user_prefix}_notifications_v2 SET seen = 1 WHERE id = @id"),
        &ParamsBuilder::new().set("id", id).build(),
    )
    .map(affected_count)
}

#[cfg(test)]
mod tests;
