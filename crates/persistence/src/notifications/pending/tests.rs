use super::*;
use crate::notifications::{notification_add_v1, notification_add_v2};
use serde_json::json;
struct Fixture {
    db: DatabaseService,
    dir: std::path::PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "pending-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self {
            db: DatabaseService::new(&dir.join("test.sqlite3")).unwrap(),
            dir,
        }
    }
    #[allow(clippy::too_many_arguments)]
    fn add(
        &self,
        version: i64,
        id: &str,
        kind: &str,
        seen: bool,
        expired: bool,
        at: &str,
        expires: &str,
    ) {
        let row = json!({"id":id,"type":kind,"seen":seen,"$isExpired":expired,"created_at":at,"createdAt":at,"expiresAt":expires});
        if version == 1 {
            notification_add_v1(&self.db, "usr_pending".into(), row).unwrap()
        } else {
            notification_add_v2(&self.db, "usr_pending".into(), row).unwrap()
        }
    }
    fn page(
        &self,
        limit: i64,
        before: Option<NotificationPendingCursor>,
    ) -> NotificationPendingQueryOutput {
        notification_pending_query(
            &self.db,
            NotificationPendingQueryInput {
                user_id: "usr_pending".into(),
                limit,
                before_created_at: before
                    .as_ref()
                    .map(|c| c.created_at.clone())
                    .unwrap_or_default(),
                before_id: before.map(|c| c.id).unwrap_or_default(),
                after_created_at: "".into(),
                after_id: "".into(),
            },
        )
        .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
#[test]
fn old_pending_remains_reachable_past_501_system_rows_with_full_count() {
    let f = Fixture::new();
    for i in 0..501 {
        f.add(
            2,
            &format!("system{i}"),
            "moderation.notice",
            true,
            false,
            "2026-01-01T00:00:00Z",
            "",
        );
    }
    f.add(
        1,
        "old-invite",
        "invite",
        true,
        false,
        "2020-01-01T00:00:00Z",
        "",
    );
    f.add(
        1,
        "old-friend",
        "friendRequest",
        false,
        false,
        "2020-01-02T00:00:00Z",
        "",
    );
    let p = f.page(1, None);
    assert_eq!(p.total_count, 2);
    assert_eq!(p.rows[0].id, "old-friend");
    assert!(p.has_more);
    let p = f.page(1, p.next_cursor);
    assert_eq!(p.total_count, 2);
    assert_eq!(p.rows[0].id, "old-invite");
    assert!(!p.has_more);
    assert!(p.next_cursor.is_none());
}
#[test]
fn exact_pending_predicate_version_precedence_and_expiry() {
    let f = Fixture::new();
    let at = "2020-01-01T00:00:00Z";
    for (version, id, kind, seen, expired, expires) in [
        (1, "invite-seen", "invite", true, false, ""),
        (1, "request-seen", "requestInvite", true, false, ""),
        (1, "friend-unseen", "friendRequest", false, false, ""),
        (1, "friend-seen", "friendRequest", true, false, ""),
        (1, "boop-v1", "boop", false, false, ""),
        (1, "expired-v1", "invite", false, true, ""),
        (2, "boop-unseen", "boop", false, false, ""),
        (2, "boop-seen", "boop", true, false, ""),
        (
            2,
            "group-unseen",
            "group.invite",
            false,
            false,
            "not-a-date",
        ),
        (2, "system-unseen", "moderation.notice", false, false, ""),
        (2, "vrcc-unseen", "vrcc.note.invite", false, false, ""),
        (
            2,
            "expired-v2",
            "invite",
            false,
            false,
            "2000-01-01T00:00:00+08:00",
        ),
        (
            2,
            "invite-invalid-expiry",
            "invite",
            true,
            false,
            "not-a-date",
        ),
        (
            2,
            "request-future",
            "requestInvite",
            true,
            false,
            "2999-01-01T00:00:00-08:00",
        ),
        (1, "collision", "invite", false, false, ""),
        (2, "collision", "boop", true, false, ""),
    ] {
        f.add(version, id, kind, seen, expired, at, expires);
    }
    let p = f.page(200, None);
    let ids = p
        .rows
        .iter()
        .map(|r| r.id.as_str())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        ids,
        std::collections::BTreeSet::from([
            "invite-seen",
            "request-seen",
            "friend-unseen",
            "boop-unseen",
            "group-unseen",
            "invite-invalid-expiry",
            "request-future"
        ])
    );
    assert_eq!(p.total_count, 7);
    // Actual reader rotation and upgrade/writer all carry the registered function.
    for _ in 0..8 {
        assert_eq!(f.page(200, None).total_count, 7);
    }
    // Offset dates on opposite sides of the same instant must match chrono, not text order.
    let now = Utc::now();
    let past = (now - chrono::Duration::seconds(10))
        .with_timezone(&chrono::FixedOffset::east_opt(12 * 3600).unwrap())
        .to_rfc3339();
    let future = (now + chrono::Duration::seconds(60))
        .with_timezone(&chrono::FixedOffset::west_opt(12 * 3600).unwrap())
        .to_rfc3339();
    let values =
        f.db.execute(
            "SELECT vrcx_notification_expired(@past,@now), vrcx_notification_expired(@future,@now)",
            &ParamsBuilder::new()
                .set("past", past)
                .set("future", future)
                .set("now", now.to_rfc3339())
                .build(),
        )
        .unwrap();
    assert_eq!(values[0], vec![json!(1), json!(0)]);
    f.db.begin_upgrade(1, 2).unwrap();
    assert_eq!(f.page(200, None).total_count, 7);
}
#[test]
fn same_millisecond_composite_pages_are_bounded_and_count_is_not_cursor_limited() {
    let f = Fixture::new();
    for i in 0..503 {
        f.add(
            2,
            &format!("pending{i:04}"),
            "invite",
            true,
            false,
            "2020-01-01T00:00:00.123Z",
            "",
        );
    }
    let mut cursor = None;
    let mut ids = std::collections::HashSet::new();
    loop {
        let p = f.page(50, cursor);
        assert_eq!(p.total_count, 503);
        assert!(p.rows.len() <= 50);
        for row in p.rows {
            assert!(ids.insert(row.id));
        }
        if !p.has_more {
            break;
        }
        cursor = p.next_cursor;
    }
    assert_eq!(ids.len(), 503);
    let p = f.page(
        50,
        Some(NotificationPendingCursor {
            created_at: "1900-01-01T00:00:00Z".into(),
            id: "past-end".into(),
        }),
    );
    assert!(p.rows.is_empty());
    assert_eq!(p.total_count, 503);
    assert!(!p.has_more);
}
#[test]
fn newer_pending_pages_return_adjacent_descending_window_and_directional_cursor() {
    let f = Fixture::new();
    for i in 0..10 {
        f.add(
            2,
            &format!("p{i:02}"),
            "invite",
            true,
            false,
            "2020-01-01T00:00:00Z",
            "",
        );
    }
    let p = notification_pending_query(
        &f.db,
        NotificationPendingQueryInput {
            user_id: "usr_pending".into(),
            limit: 3,
            before_created_at: "".into(),
            before_id: "".into(),
            after_created_at: "2020-01-01T00:00:00Z".into(),
            after_id: "p02".into(),
        },
    )
    .unwrap();
    assert_eq!(
        p.rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["p05", "p04", "p03"]
    );
    assert_eq!(p.total_count, 10);
    assert!(p.has_more);
    assert_eq!(p.next_cursor.unwrap().id, "p05");
}
#[test]
fn validation_empty_scope_and_query_plan_indexes() {
    let f = Fixture::new();
    for (limit, at, id) in [
        (0, "", ""),
        (201, "", ""),
        (50, "invalid", "id"),
        (50, "2020-01-01T00:00:00Z", ""),
        (50, "", "id"),
    ] {
        assert!(notification_pending_query(
            &f.db,
            NotificationPendingQueryInput {
                user_id: "usr_pending".into(),
                limit,
                before_created_at: at.into(),
                before_id: id.into(),
                after_created_at: "".into(),
                after_id: "".into()
            }
        )
        .is_err());
    }
    let p = notification_pending_query(
        &f.db,
        NotificationPendingQueryInput {
            user_id: "".into(),
            limit: 50,
            before_created_at: "".into(),
            before_id: "".into(),
            after_created_at: "".into(),
            after_id: "".into(),
        },
    )
    .unwrap();
    assert_eq!(p.total_count, 0);
    for (before_at, before_id, after_at, after_id) in [
        ("", "", "", "id"),
        ("", "", "invalid", "id"),
        ("2020-01-01T00:00:00Z", "id", "2020-01-01T00:00:00Z", "id"),
    ] {
        assert!(notification_pending_query(
            &f.db,
            NotificationPendingQueryInput {
                user_id: "usr_pending".into(),
                limit: 50,
                before_created_at: before_at.into(),
                before_id: before_id.into(),
                after_created_at: after_at.into(),
                after_id: after_id.into()
            }
        )
        .is_err());
    }
    f.add(1, "p", "invite", true, false, "2020-01-01T00:00:00Z", "");
    let params = ParamsBuilder::new()
        .set("now", Utc::now().to_rfc3339())
        .set("fetch_limit", 51)
        .build();
    let plan =
        f.db.execute(
            &format!(
                "EXPLAIN QUERY PLAN {}",
                pending_sql("usrpending", false, false)
            ),
            &params,
        )
        .unwrap();
    let details = plan
        .iter()
        .map(|r| r[3].as_str().unwrap())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(details.contains("type_created_ms_id_idx"), "{details}");
    assert!(
        details.contains("sqlite_autoindex_usrpending_notifications_v2"),
        "{details}"
    );
}
