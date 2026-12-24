mod diagnostics;
pub use diagnostics::notification_diagnostics_query;
mod key;
mod pending;
mod query;
pub use pending::notification_pending_query;
pub(crate) use pending::register_pending_functions;
mod schema;
mod time;
mod types;

pub(crate) use time::{notification_epoch_ms, parse_notification_epoch_ms};
mod write;

pub use query::{
    notification_has_unseen_action_required, notification_has_unseen_action_required_excluding,
    notification_list_query, notification_rows_query, UNSEEN_ACTION_EXCLUDED_ID_PREFIXES,
};
pub(crate) use schema::APP_NOTIFICATION_COLUMNS;
pub use types::{
    NotificationListCursor, NotificationListItemOutput, NotificationListQueryInput,
    NotificationRowsOutput, NotificationRowsQueryInput, NotificationV1RowOutput,
    NotificationV2RowOutput,
};
pub(crate) use write::{
    expire_notification, insert_app_notification, mark_notification_seen,
    mark_notification_seen_up_to, update_notification_v2, upsert_notification_v1,
    upsert_notification_v2,
};
pub use write::{
    notification_add_v1, notification_add_v2, notification_delete, notification_expire,
    notification_friend_requests_sync, notification_mark_read_bulk, notification_mark_seen_up_to,
    notification_update_expired, notification_v2_expire, notification_v2_mark_seen,
    NotificationRead,
};

#[cfg(test)]
mod query_integration_tests;
