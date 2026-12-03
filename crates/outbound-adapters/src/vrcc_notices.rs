// SPDX-License-Identifier: MPL-2.0

//! 星遇同频站外提醒在通知中心里的那几行。
//!
//! 通知表单行写入、批次事务与已读游标的适配：宿主（`runtime-host-desktop`）不直接碰
//! persistence 的查询函数，见 `backend_architecture` 的
//! `desktop_runtime_host_reaches_infrastructure_only_through_listed_modules`。

use serde_json::Value;
use vrcx_0_persistence::DatabaseService;

use crate::Result;

/// 写一条站外提醒行。按 id 冲突合并，`seen` 取两边较大的那个。
pub fn upsert_vrcc_notice_row(db: &DatabaseService, owner: &str, row: Value) -> Result<()> {
    vrcx_0_persistence::notifications::notification_add_v2(db, owner.to_string(), row)
        .map_err(crate::Error::from)
}

/// 一来源的一批提醒及可选已读游标原子落库；任一语句失败整批回滚。
pub fn write_vrcc_notice_batch(
    db: &DatabaseService,
    owner: &str,
    rows: Vec<Value>,
    seen_up_to: Option<(&str, i64)>,
) -> Result<()> {
    let owner = vrcx_0_core::OwnerId::new(owner);
    let batch = vrcx_0_persistence::realtime::RealtimePersistenceBatch {
        notification_v2_upserts: rows,
        ..Default::default()
    };
    match seen_up_to {
        Some((prefix, read)) => {
            vrcx_0_persistence::realtime::write_realtime_batch_with_notification_seen_up_to(
                db, &owner, &batch, prefix, read,
            )
        }
        None => vrcx_0_persistence::realtime::write_realtime_batch(db, &owner, &batch),
    }
    .map(|_| ())
    .map_err(crate::Error::from)
}

/// 把 id 以 `id_prefix` 开头、编号不大于 `read` 的站外提醒行标成已读。
pub fn mark_vrcc_notice_rows_seen_up_to(
    db: &DatabaseService,
    owner: &str,
    id_prefix: &str,
    read: i64,
) -> Result<()> {
    vrcx_0_persistence::notifications::notification_mark_seen_up_to(
        db,
        owner.to_string(),
        id_prefix,
        read,
    )
    .map_err(crate::Error::from)
}
