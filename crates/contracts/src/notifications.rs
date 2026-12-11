use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use vrcx_0_core::notification_group::{notification_group_key, NotificationGroupFacts};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRowsQueryInput {
    pub user_id: String,
    #[serde(default)]
    pub filters: Vec<String>,
    pub per_table_limit: i64,
    #[serde(default)]
    pub include_unseen: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct NotificationV1RowOutput {
    pub id: String,
    pub created_at: String,
    pub r#type: String,
    pub sender_user_id: String,
    pub sender_username: String,
    pub receiver_user_id: String,
    pub message: String,
    pub world_id: String,
    pub world_name: String,
    pub image_url: String,
    pub invite_message: String,
    pub request_message: String,
    pub response_message: String,
    pub location: String,
    pub expired: i64,
    pub seen: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct NotificationV2RowOutput {
    pub id: String,
    pub created_at: String,
    pub updated_at: String,
    pub expires_at: String,
    pub r#type: String,
    pub link: String,
    pub link_text: String,
    pub message: String,
    pub title: String,
    pub image_url: String,
    pub seen: i64,
    pub sender_user_id: String,
    pub sender_username: String,
    pub data: String,
    pub responses: String,
    pub details: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRowsOutput {
    pub v1_rows: Vec<NotificationV1RowOutput>,
    pub v2_rows: Vec<NotificationV2RowOutput>,
    pub unseen_v2_rows: Vec<NotificationV2RowOutput>,
}

#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationListQueryInput {
    pub user_id: String,
    #[serde(default)]
    pub search: String,
    /// 空串查询所有来源；`vrchat` 和 `vrcc` 查询相应来源。
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub filters: Vec<String>,
    /// Exact upstream event kinds in the Orbitune history.
    #[serde(default)]
    pub vrcc_kinds: Vec<String>,
    /// Also match Orbitune rows with a missing or unrecognized event kind.
    #[serde(default)]
    pub vrcc_other: bool,
    #[serde(default)]
    pub per_table_limit: i64,
    #[serde(default)]
    pub limit: i64,
    #[serde(default)]
    pub include_unseen: bool,
    /// 向前翻页的游标：上一页最后一行的时间（RFC3339）。
    ///
    /// 空串表示「没有游标」，从最新一页开始——用空串而不是 `Option`，与
    /// `search` 等字段保持一致，前端不必区分「没传」和「传了空串」。
    #[serde(default)]
    pub before_created_at: String,
    /// 复合游标的第二段：同一时刻的多行再按 id 倒序切一刀。
    ///
    /// 只给 `before_created_at` 不给 id 时按「严格早于该时刻」切，
    /// **同一毫秒里的行会在页边界上丢掉**；两者都给才不重不漏。
    #[serde(default)]
    pub before_id: String,
    /// 较新紧邻页的游标：当前窗口第一行的时间（RFC3339）。
    ///
    /// 严格晚于游标，按升序取最近的 limit 条，最终仍按倒序输出。
    /// 空串表示没有 after 游标；不能与任一 before 字段同时给出，
    /// 也不能与 include_unseen = true 同用（未读扩展不属于有界历史页）。
    #[serde(default)]
    pub after_created_at: String,
    /// 同时间按 id 严格大于切页；与时间一起给才不重不漏。
    ///
    /// 只给时间时严格晚于该时刻，跳过同时间行；只给 id 将拒绝。
    #[serde(default)]
    pub after_id: String,
}

/// Dedicated VRChat business-pending page, independent of history/unread expansion.
#[derive(Debug, Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPendingQueryInput {
    pub user_id: String,
    #[serde(default = "notification_pending_default_limit")]
    pub limit: i64,
    #[serde(default)]
    pub before_created_at: String,
    #[serde(default)]
    pub before_id: String,
    #[serde(default)]
    pub after_created_at: String,
    #[serde(default)]
    pub after_id: String,
}

fn notification_pending_default_limit() -> i64 {
    50
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPendingCursor {
    pub created_at: String,
    pub id: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPendingQueryOutput {
    pub rows: Vec<NotificationListItemOutput>,
    /// Entire current pending set, not restricted by the page cursor.
    pub total_count: i64,
    /// Whether another page exists in the requested direction.
    pub has_more: bool,
    /// Directional continuation: last row for before, first displayed row for after.
    /// Cursor is absent when that direction has no further records.
    pub next_cursor: Option<NotificationPendingCursor>,
    pub queried_at: String,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationListItemOutput {
    pub id: String,
    pub version: i64,
    pub created_at: String,
    /// Legal RFC3339 cursor for the millisecond ordering key; display text stays unchanged.
    pub cursor_created_at: String,
    #[serde(rename = "created_at")]
    pub created_at_legacy: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub updated_at: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub expires_at: String,
    pub r#type: String,
    /// Notification origin. Empty only for a historical row without a type.
    pub source: String,
    /// Upstream event code for an external source. Empty when it is unavailable.
    pub event_kind: String,
    pub link: String,
    pub link_text: String,
    pub message: String,
    pub title: String,
    pub image_url: String,
    pub seen: bool,
    pub sender_user_id: String,
    pub sender_username: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub receiver_user_id: String,
    pub data: Value,
    pub responses: Value,
    pub details: Value,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub location: String,
    pub expired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_key: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppNotification {
    pub id: String,
    pub created_at: String,
    pub r#type: String,
    pub subject_id: String,
    pub subject_name: String,
    pub image_url: String,
    pub message_key: String,
    pub message_params: BTreeMap<String, String>,
}

impl AppNotification {
    pub fn list_item(&self) -> NotificationListItemOutput {
        let data = json!({});
        let details = json!({
            "messageKey": self.message_key,
            "messageParams": self.message_params,
        });
        let group_key = notification_group_key(&NotificationGroupFacts {
            kind: &self.r#type,
            sender_user_id: &self.subject_id,
            data: &data,
            details: &details,
        });
        NotificationListItemOutput {
            id: self.id.clone(),
            version: 1,
            created_at: self.created_at.clone(),
            cursor_created_at: vrcx_0_core::time::notification_cursor_created_at(&self.created_at),
            created_at_legacy: self.created_at.clone(),
            updated_at: String::new(),
            expires_at: String::new(),
            r#type: self.r#type.clone(),
            source: "vrchat".into(),
            event_kind: String::new(),
            link: String::new(),
            link_text: String::new(),
            message: String::new(),
            title: String::new(),
            image_url: self.image_url.clone(),
            seen: true,
            sender_user_id: self.subject_id.clone(),
            sender_username: self.subject_name.clone(),
            receiver_user_id: String::new(),
            data,
            responses: json!([]),
            details,
            location: String::new(),
            expired: false,
            group_key,
        }
    }
}
