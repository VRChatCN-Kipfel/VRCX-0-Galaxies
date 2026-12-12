use std::path::PathBuf;

use serde_json::json;

use super::types::AppNotification;
use super::{
    notification_add_v1, notification_add_v2, notification_delete,
    notification_friend_requests_sync, notification_has_unseen_action_required,
    notification_has_unseen_action_required_excluding, notification_list_query,
    notification_mark_read_bulk, NotificationListItemOutput, NotificationListQueryInput,
    NotificationRead,
};
use crate::{DatabaseService, Error};

fn mark_read(db: &DatabaseService, user_id: &str, id: &str, version: i64) -> Result<(), Error> {
    notification_mark_read_bulk(
        db,
        user_id.into(),
        vec![NotificationRead {
            id: id.into(),
            version,
            expire: false,
        }],
    )
}

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(name: &str) -> Self {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "vrcx-0-notification-query-{name}-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn test_db(name: &str) -> Result<(TestDir, DatabaseService), Error> {
    let dir = TestDir::new(name);
    let db = DatabaseService::new(&dir.path.join("VRCX-0.sqlite3"))?;
    Ok((dir, db))
}

fn add_v1(
    db: &DatabaseService,
    user_id: &str,
    id: &str,
    created_at: &str,
    message: &str,
) -> Result<(), Error> {
    notification_add_v1(
        db,
        user_id.into(),
        json!({
            "id": id,
            "created_at": created_at,
            "type": "invite",
            "message": message,
            "senderUserId": "usr_sender_v1",
            "senderUsername": "Legacy Sender",
            "details": { "worldId": "wrld_v1" }
        }),
    )
}

fn add_v2(
    db: &DatabaseService,
    user_id: &str,
    id: &str,
    created_at: &str,
    seen: bool,
    expires_at: &str,
) -> Result<(), Error> {
    notification_add_v2(
        db,
        user_id.into(),
        json!({
            "id": id,
            "createdAt": created_at,
            "updatedAt": created_at,
            "expiresAt": expires_at,
            "type": "invite",
            "message": format!("message-{id}"),
            "title": format!("title-{id}"),
            "seen": seen,
            "senderUserId": "usr_sender_v2",
            "senderUsername": "Current Sender",
            "data": {},
            "responses": [],
            "details": { "worldId": "wrld_v2" }
        }),
    )
}

fn query(
    db: &DatabaseService,
    user_id: &str,
    per_table_limit: i64,
    limit: i64,
    include_unseen: bool,
) -> Result<Vec<NotificationListItemOutput>, Error> {
    notification_list_query(
        db,
        NotificationListQueryInput {
            vrcc_kinds: Vec::new(),
            vrcc_other: false,
            user_id: user_id.into(),
            search: String::new(),
            source: String::new(),
            filters: Vec::new(),
            per_table_limit,
            limit,
            include_unseen,
            before_created_at: String::new(),
            before_id: String::new(),
            after_created_at: String::new(),
            after_id: String::new(),
        },
    )
}

fn query_page(
    db: &DatabaseService,
    user_id: &str,
    page_size: i64,
    cursor: Option<&(String, String)>,
) -> Result<Vec<NotificationListItemOutput>, Error> {
    notification_list_query(
        db,
        NotificationListQueryInput {
            vrcc_kinds: Vec::new(),
            vrcc_other: false,
            user_id: user_id.into(),
            search: String::new(),
            source: String::new(),
            filters: Vec::new(),
            per_table_limit: page_size,
            limit: page_size,
            include_unseen: false,
            before_created_at: cursor.map(|(at, _)| at.clone()).unwrap_or_default(),
            before_id: cursor.map(|(_, id)| id.clone()).unwrap_or_default(),
            after_created_at: String::new(),
            after_id: String::new(),
        },
    )
}

fn after_query_input(
    user_id: &str,
    at: &str,
    id: &str,
    page_size: i64,
) -> NotificationListQueryInput {
    NotificationListQueryInput {
        vrcc_kinds: Vec::new(),
        vrcc_other: false,
        user_id: user_id.into(),
        search: String::new(),
        source: String::new(),
        filters: Vec::new(),
        per_table_limit: page_size,
        limit: page_size,
        include_unseen: false,
        before_created_at: String::new(),
        before_id: String::new(),
        after_created_at: at.into(),
        after_id: id.into(),
    }
}

fn add_app(db: &DatabaseService, owner: &str, id: &str, at: &str) -> Result<(), Error> {
    crate::realtime::write_realtime_batch(
        db,
        &crate::ownership::OwnerId::new(owner),
        &crate::realtime::RealtimePersistenceBatch {
            app_notification_upserts: vec![AppNotification {
                id: id.into(),
                created_at: at.into(),
                r#type: "groupChange".into(),
                subject_id: "grp_1".into(),
                subject_name: "Club".into(),
                image_url: String::new(),
                message_key: "notifications.group_left".into(),
                message_params: Default::default(),
            }],
            ..Default::default()
        },
    )?;
    Ok(())
}

#[test]
fn independent_legal_cursor_pages_invalid_legacy_text_in_all_sources() -> Result<(), Error> {
    let (_dir, db) = test_db("invalid-display-cursors")?;
    let owner = "usr_owner";
    add_v1(&db, owner, "a", "not-a-date", "legacy")?;
    add_v2(&db, owner, "b", "another-invalid-date", true, "")?;
    add_app(&db, owner, "c", "invalid-app-date")?;
    let epoch = "1970-01-01T00:00:00.000Z";
    let rows = query(&db, owner, 10, 10, false)?;
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        ["c", "b", "a"]
    );
    for row in &rows {
        assert_eq!(row.cursor_created_at, epoch);
        assert_eq!(row.created_at, row.created_at_legacy);
        assert!(super::parse_notification_epoch_ms(&row.created_at).is_none());
        assert_eq!(serde_json::to_value(row).unwrap()["cursorCreatedAt"], epoch);
    }
    let mut before = None;
    let mut descending = Vec::new();
    for _ in 0..5 {
        let page = query_page(&db, owner, 1, before.as_ref())?;
        if page.is_empty() {
            break;
        }
        let last = page.last().unwrap();
        before = Some((last.cursor_created_at.clone(), last.id.clone()));
        descending.extend(page.into_iter().map(|row| row.id));
    }
    assert_eq!(descending, ["c", "b", "a"]);
    let mut after = ("1969-12-31T23:59:59.999Z".to_string(), String::new());
    let mut ascending = Vec::new();
    for _ in 0..5 {
        let page = notification_list_query(&db, after_query_input(owner, &after.0, &after.1, 1))?;
        if page.is_empty() {
            break;
        }
        after = (page[0].cursor_created_at.clone(), page[0].id.clone());
        ascending.extend(page.into_iter().rev().map(|row| row.id));
    }
    assert_eq!(ascending, ["a", "b", "c"]);
    Ok(())
}

#[test]
fn mixed_rfc3339_formats_page_both_directions_by_millisecond_key() -> Result<(), Error> {
    let (_dir, db) = test_db("mixed-epoch-pages")?;
    let owner = "usr_owner";
    let values = [
        ("a", "2026-04-04T00:00:00Z"),
        ("b", "2026-04-04T00:00:00.000Z"),
        ("c", "2026-04-04T00:00:00.1Z"),
        ("d", "2026-04-04T08:00:00.100+08:00"),
        ("e", "2026-04-04T00:00:00.1239Z"),
        ("f", "2026-04-04T00:00:00.1234Z"),
        ("g", "2026-04-04T00:00:00.9999Z"),
    ];
    for (id, at) in values {
        for suffix in ["1", "2", "3"] {
            let id = format!("{id}{suffix}");
            match suffix {
                "1" => add_v1(&db, owner, &id, at, "legacy")?,
                "2" => add_v2(&db, owner, &id, at, true, "")?,
                _ => add_app(&db, owner, &id, at)?,
            }
        }
    }
    // Simulate legacy rows whose derived keys have not yet been populated.
    for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
        db.execute_non_query(
            &format!("UPDATE usrowner_{suffix} SET created_at_ms = 0"),
            &Default::default(),
        )?;
    }
    crate::galaxies_migrations::run(&db, &crate::migration::NoopProgress)?;
    let expected = query(&db, owner, 100, 100, false)?
        .into_iter()
        .map(|row| row.id)
        .collect::<Vec<_>>();
    assert_eq!(&expected[..3], &["g3", "g2", "g1"]);
    assert_eq!(&expected[3..6], &["f3", "f2", "f1"]);
    for size in [1, 2, 4] {
        let mut before = None;
        let mut descending = Vec::new();
        for _ in 0..30 {
            let rows = query_page(&db, owner, size, before.as_ref())?;
            if rows.is_empty() {
                break;
            }
            let last = rows.last().unwrap();
            before = Some((last.created_at.clone(), last.id.clone()));
            descending.extend(rows.into_iter().map(|row| row.id));
        }
        assert_eq!(descending, expected);
        let mut after = ("2026-04-03T00:00:00Z".to_owned(), String::new());
        let mut ascending = Vec::new();
        for _ in 0..30 {
            let rows =
                notification_list_query(&db, after_query_input(owner, &after.0, &after.1, size))?;
            if rows.is_empty() {
                break;
            }
            after = (rows[0].created_at.clone(), rows[0].id.clone());
            ascending.extend(rows.into_iter().rev().map(|row| row.id));
        }
        assert_eq!(
            ascending,
            expected.iter().rev().cloned().collect::<Vec<_>>()
        );
    }
    let mut invalid = after_query_input(owner, "not-a-date", "a1", 2);
    assert!(matches!(
        notification_list_query(&db, invalid),
        Err(Error::InvalidData(_))
    ));
    invalid = after_query_input(owner, "", "", 2);
    invalid.before_created_at = "not-a-date".into();
    assert!(matches!(
        notification_list_query(&db, invalid),
        Err(Error::InvalidData(_))
    ));
    Ok(())
}

#[test]
fn after_cursor_walks_equal_timestamp_history_without_duplicates_or_gaps() -> Result<(), Error> {
    let (_dir, db) = test_db("after-ties")?;
    let owner = "usr_owner";
    let at = "2026-04-04T00:00:00Z";
    add_v2(&db, owner, "n0", "2026-04-03T00:00:00Z", true, "")?;
    add_v1(&db, owner, "n1", at, "legacy")?;
    add_v2(&db, owner, "n2", at, true, "")?;
    add_app(&db, owner, "n3", at)?;
    add_v2(&db, owner, "n4", "2026-04-05T00:00:00Z", true, "")?;
    let mut cursor = ("2026-04-02T00:00:00Z".to_string(), String::new());
    let mut collected = Vec::new();
    for _ in 0..10 {
        let page = notification_list_query(&db, after_query_input(owner, &cursor.0, &cursor.1, 2))?;
        if page.is_empty() {
            break;
        }
        let first = &page[0];
        cursor = (first.created_at.clone(), first.id.clone());
        // 输出仍然 DESC；翻向较新时按每页反序拼接才是全局 ASC。
        collected.extend(page.into_iter().rev().map(|row| row.id));
    }
    assert_eq!(collected, vec!["n0", "n1", "n2", "n3", "n4"]);
    Ok(())
}

#[test]
fn after_cursor_returns_nearest_page_across_all_sources_not_latest_page() -> Result<(), Error> {
    let (_dir, db) = test_db("after-nearest")?;
    let owner = "usr_owner";
    let at = "2026-04-04T00:00:00Z";
    // 每张表都超过 LIMIT，能分别抓出 SQL DESC 和合并后错误截取最新页。
    for index in 0..6 {
        add_v1(&db, owner, &format!("n{index}a"), at, "legacy")?;
        add_v2(&db, owner, &format!("n{index}b"), at, true, "")?;
        add_app(&db, owner, &format!("n{index}c"), at)?;
    }
    let rows = notification_list_query(&db, after_query_input(owner, at, "n0c", 3))?;
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        vec!["n1c", "n1b", "n1a"]
    );
    let next = notification_list_query(&db, after_query_input(owner, at, &rows[0].id, 3))?;
    assert_eq!(
        next.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        vec!["n2c", "n2b", "n2a"]
    );
    Ok(())
}

#[test]
fn after_cursor_filters_source_types_before_limit_and_isolates_accounts() -> Result<(), Error> {
    let (_dir, db) = test_db("after-filter-owner")?;
    let at = "2026-04-04T00:00:00Z";
    for owner in ["usr_owner_a", "usr_owner_b"] {
        for index in 0..4 {
            add_v1(&db, owner, &format!("n{index}a"), at, "legacy")?;
            add_app(&db, owner, &format!("n{index}b"), at)?;
            notification_add_v2(
                &db,
                owner.into(),
                json!({
                    "id": format!("n{index}c"), "createdAt": at, "type": "vrcc.notice", "source": "vrcc", "eventKind": "chat",
                    "message": owner, "seen": true
                }),
            )?;
        }
    }
    notification_add_v2(
        &db,
        "usr_owner_b".into(),
        json!({
            "id": "n0d", "createdAt": at, "type": "vrcc.notice", "source": "vrcc", "eventKind": "link", "seen": true
        }),
    )?;
    for owner in ["usr_owner_a", "usr_owner_b"] {
        let mut input = after_query_input(owner, at, "n0b", 2);
        input.source = "vrcc".into();
        input.vrcc_kinds = vec!["chat".into(), "link".into()];
        let rows = notification_list_query(&db, input)?;
        let expected = if owner == "usr_owner_a" {
            vec!["n1c", "n0c"]
        } else {
            vec!["n0d", "n0c"]
        };
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            expected
        );
        assert_eq!(
            rows.iter().find(|row| row.id == "n0c").unwrap().message,
            owner
        );
        assert!(rows
            .iter()
            .all(|row| row.version == 2 && row.r#type.starts_with("vrcc.")));
    }
    Ok(())
}

#[test]
fn after_cursor_validation_and_timestamp_only_semantics_are_explicit() -> Result<(), Error> {
    let (_dir, db) = test_db("after-validation")?;
    let owner = "usr_owner";
    let at = "2026-04-04T00:00:00Z";
    add_v2(&db, owner, "same", at, false, "")?;
    add_v2(&db, owner, "later", "2026-04-05T00:00:00Z", true, "")?;
    let rows = notification_list_query(&db, after_query_input(owner, at, "", 2))?;
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        vec!["later"]
    );
    let mut invalid = after_query_input(owner, at, "same", 2);
    invalid.before_created_at = at.into();
    assert!(
        matches!(notification_list_query(&db, invalid), Err(Error::InvalidData(message)) if message.contains("cannot be combined"))
    );
    let mut invalid = after_query_input(owner, at, "same", 2);
    invalid.before_id = "same".into();
    assert!(
        matches!(notification_list_query(&db, invalid), Err(Error::InvalidData(message)) if message.contains("cannot be combined"))
    );
    assert!(
        matches!(notification_list_query(&db, after_query_input(owner, "", "same", 2)), Err(Error::InvalidData(message)) if message.contains("requires after_created_at"))
    );
    let mut invalid = after_query_input(owner, at, "same", 2);
    invalid.include_unseen = true;
    assert!(
        matches!(notification_list_query(&db, invalid), Err(Error::InvalidData(message)) if message.contains("unseen expansion"))
    );
    Ok(())
}

#[test]
fn valid_before_and_after_cursors_reject_unseen_expansion() -> Result<(), Error> {
    let (_dir, db) = test_db("cursor-unseen-validation")?;
    let owner = "usr_owner";
    let at = "2026-04-04T00:00:00Z";
    for (id, created_at) in [
        ("older", "2026-04-03T00:00:00Z"),
        ("same", at),
        ("later", "2026-04-05T00:00:00Z"),
    ] {
        add_v2(&db, owner, id, created_at, false, "")?;
    }

    // 真实 SQLite 中游标两侧均有未读行；扩展会把游标范围外的行带回。
    for after in [false, true] {
        for id in ["", "same"] {
            let mut input = search_query_input(owner, "", 10);
            if after {
                input.after_created_at = format!(" {at} ");
                input.after_id = id.into();
            } else {
                input.before_created_at = format!(" {at} ");
                input.before_id = id.into();
            }
            let rows = notification_list_query(
                &db,
                NotificationListQueryInput {
                    before_created_at: input.before_created_at.clone(),
                    before_id: input.before_id.clone(),
                    after_created_at: input.after_created_at.clone(),
                    after_id: input.after_id.clone(),
                    ..search_query_input(owner, "", 10)
                },
            )?;
            assert_eq!(
                rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                if after { vec!["later"] } else { vec!["older"] },
                "after={after}, id={id}"
            );
            input.include_unseen = true;
            assert!(
                matches!(notification_list_query(&db, input), Err(Error::InvalidData(message)) if message.contains("cursor") && message.contains("unseen expansion")),
                "after={after}, id={id}"
            );
        }
    }

    // 空白时间不是有效游标；初次加载仍允许未读扩展。
    let mut initial = search_query_input(owner, "", 10);
    initial.before_created_at = " \t ".into();
    initial.after_created_at = " \t ".into();
    initial.include_unseen = true;
    assert_eq!(
        notification_list_query(&db, initial)?
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec!["later", "same", "older"]
    );
    Ok(())
}

#[test]
fn old_notification_query_payload_defaults_after_fields() {
    let input: NotificationListQueryInput =
        serde_json::from_value(json!({ "userId": "usr_owner" })).unwrap();
    assert!(input.source.is_empty());
    assert!(input.before_created_at.is_empty());
    assert!(input.before_id.is_empty());
    assert!(input.after_created_at.is_empty());
    assert!(input.after_id.is_empty());
}

/// 游标翻页：同一毫秒里的多行也不能重、不能漏。
///
/// 只用 `created_at <` 切不干净——三条挤在 `00:00:00` 时，要么整秒被跳过、
/// 要么整秒重来一遍。`(created_at, id)` 复合游标才排得出先后。
#[test]
fn cursor_paging_walks_history_without_duplicates_or_gaps() -> Result<(), Error> {
    let (_dir, db) = test_db("cursor-paging")?;
    let user_id = "usr_owner";
    for (id, created_at) in [
        ("n4", "2026-04-04T00:00:01Z"),
        ("n3", "2026-04-04T00:00:00Z"),
        ("n2", "2026-04-04T00:00:00Z"),
        ("n1", "2026-04-04T00:00:00Z"),
        ("n0", "2026-04-03T00:00:00Z"),
    ] {
        add_v2(&db, user_id, id, created_at, true, "")?;
    }

    let mut collected: Vec<String> = Vec::new();
    let mut cursor: Option<(String, String)> = None;
    // 五条、每页两条：最多三页就该翻完，给十次是防死循环。
    for _ in 0..10 {
        let page = query_page(&db, user_id, 2, cursor.as_ref())?;
        if page.is_empty() {
            break;
        }
        let last = page.last().expect("non-empty page");
        cursor = Some((last.created_at.clone(), last.id.clone()));
        collected.extend(page.into_iter().map(|row| row.id));
    }

    assert_eq!(collected, vec!["n4", "n3", "n2", "n1", "n0"]);
    Ok(())
}

#[test]
fn merged_notification_list_keeps_original_v2_precedence_and_global_order() -> Result<(), Error> {
    let (_dir, db) = test_db("merge")?;
    let user_id = "usr_owner";
    add_v1(
        &db,
        user_id,
        "notif_shared",
        "2026-01-03T12:00:00Z",
        "legacy duplicate",
    )?;
    add_v2(
        &db,
        user_id,
        "notif_shared",
        "2026-01-01T10:00:00Z",
        true,
        "2099-01-01T00:00:00Z",
    )?;
    add_v1(
        &db,
        user_id,
        "notif_other",
        "2026-01-02T11:00:00Z",
        "legacy other",
    )?;

    let rows = query(&db, user_id, 10, 10, false)?;

    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        vec!["notif_other", "notif_shared"]
    );
    let shared = rows.iter().find(|row| row.id == "notif_shared").unwrap();
    assert_eq!(shared.version, 2);
    assert_eq!(shared.title, "title-notif_shared");
    assert_eq!(shared.sender_username, "Current Sender");
    Ok(())
}

#[test]
fn resolved_per_table_limit_must_cover_final_limit() -> Result<(), Error> {
    let (_dir, db) = test_db("resolved-limits")?;
    let owner = "usr_owner";
    add_v2(&db, owner, "only", "2026-04-04T00:00:00Z", false, "")?;
    // 非正值各自回退 500；比较必须在回退之后进行。
    for (per_table_limit, limit) in [(1, 2), (499, 0), (0, 501), (-1, 501), (499, -1)] {
        for include_unseen in [false, true] {
            assert!(
                matches!(query(&db, owner, per_table_limit, limit, include_unseen), Err(Error::InvalidData(message)) if message.contains("resolved perTableLimit") && message.contains("finalLimit")),
                "per_table_limit={per_table_limit}, limit={limit}, include_unseen={include_unseen}"
            );
        }
    }
    for (per_table_limit, limit) in [
        (0, 0),
        (-1, -1),
        (0, 500),
        (500, 0),
        (0, 1),
        (501, 0),
        (2, 2),
        (3, 2),
    ] {
        assert_eq!(query(&db, owner, per_table_limit, limit, false)?.len(), 1);
    }
    Ok(())
}

#[test]
fn after_single_table_candidates_do_not_fake_a_short_terminal_page() -> Result<(), Error> {
    let (_dir, db) = test_db("after-single-table-limits")?;
    let owner = "usr_owner";
    let at = "2026-04-04T00:00:00Z";
    for index in 0..6 {
        add_v2(&db, owner, &format!("n{index}"), at, true, "")?;
    }
    let mut invalid = after_query_input(owner, at, "m", 3);
    invalid.per_table_limit = 2;
    assert!(
        matches!(notification_list_query(&db, invalid), Err(Error::InvalidData(message)) if message.contains("resolved perTableLimit") && message.contains("finalLimit"))
    );
    // 同一毫秒的复合游标从全部 n* 行之前开始；时间单段会严格跳过整毫秒。
    let mut cursor_id = "m".to_string();
    let mut collected = Vec::new();
    let mut lengths = Vec::new();
    for _ in 0..4 {
        let rows = notification_list_query(&db, after_query_input(owner, at, &cursor_id, 3))?;
        lengths.push(rows.len());
        if let Some(first) = rows.first() {
            cursor_id = first.id.clone();
        }
        collected.extend(rows.into_iter().rev().map(|row| row.id));
        if *lengths.last().unwrap() < 3 {
            break;
        }
    }
    assert_eq!(lengths, vec![3, 3, 0]);
    assert_eq!(
        collected,
        (0..6).map(|i| format!("n{i}")).collect::<Vec<_>>()
    );
    Ok(())
}

#[test]
fn unseen_expansion_respects_resolved_limit_contract() -> Result<(), Error> {
    let (_dir, db) = test_db("unseen")?;
    let user_id = "usr_owner";
    add_v2(
        &db,
        user_id,
        "seen-newest",
        "2026-03-03T00:00:00Z",
        true,
        "2099-01-01T00:00:00Z",
    )?;
    add_v2(
        &db,
        user_id,
        "unseen-older",
        "2026-03-02T00:00:00Z",
        false,
        "2099-01-01T00:00:00Z",
    )?;
    add_v2(
        &db,
        user_id,
        "unseen-expired",
        "2026-03-01T00:00:00Z",
        false,
        "2000-01-01T00:00:00Z",
    )?;

    for include_unseen in [false, true] {
        assert!(matches!(
            query(&db, user_id, 1, 10, include_unseen),
            Err(Error::InvalidData(_))
        ));
        assert_eq!(
            query(&db, user_id, 1, 1, include_unseen)?
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            vec!["seen-newest"]
        );
    }
    assert_eq!(
        query(&db, user_id, 2, 2, true)?
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec!["seen-newest", "unseen-older"]
    );
    Ok(())
}

#[test]
fn notification_list_applies_final_limit_with_stable_id_ties() -> Result<(), Error> {
    let (_dir, db) = test_db("limit")?;
    let user_id = "usr_owner";
    for id in ["notif_a", "notif_c", "notif_b"] {
        add_v1(&db, user_id, id, "2026-04-01T00:00:00Z", "same timestamp")?;
    }

    let rows = query(&db, user_id, 10, 2, false)?;

    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        vec!["notif_c", "notif_b"]
    );
    Ok(())
}

#[test]
fn notification_tables_remain_scoped_to_the_requested_account() -> Result<(), Error> {
    let (_dir, db) = test_db("account-scope")?;
    add_v1(
        &db,
        "usr_owner_a",
        "notif_a",
        "2026-05-01T00:00:00Z",
        "owner a",
    )?;
    add_v1(
        &db,
        "usr_owner_b",
        "notif_b",
        "2026-05-02T00:00:00Z",
        "owner b",
    )?;

    let rows = query(&db, "usr_owner_a", 10, 10, true)?;

    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "notif_a");
    Ok(())
}

#[test]
fn seen_v1_friend_request_stays_seen_when_remote_sync_keeps_it_active() -> Result<(), Error> {
    let (_dir, db) = test_db("v1-friend-request-seen-sync")?;
    let user_id = "usr_owner";
    let friend_request = json!({
        "id": "notif_friend_request",
        "createdAt": "2026-08-20T11:00:00Z",
        "type": "friendRequest",
        "senderUserId": "usr_sender",
        "senderUsername": "Sender"
    });
    notification_add_v1(&db, user_id.into(), friend_request.clone())?;
    mark_read(&db, user_id, "notif_friend_request", 1)?;

    notification_friend_requests_sync(
        &db,
        user_id.into(),
        vec![friend_request],
        true,
        Vec::new(),
        true,
    )?;

    let rows = query(&db, user_id, 10, 10, true)?;
    assert_eq!(rows.len(), 1);
    assert!(rows[0].seen);
    assert!(!rows[0].expired);
    Ok(())
}

#[test]
fn instance_closed_keeps_its_location_after_a_reload() -> Result<(), Error> {
    let (_dir, db) = test_db("instance-closed-location")?;
    let user_id = "usr_owner";
    notification_add_v1(
        &db,
        user_id.into(),
        json!({
            "id": "notif_instance_closed",
            "created_at": "2026-09-07T02:27:00Z",
            "type": "instance.closed",
            "location": "wrld_home:12345"
        }),
    )?;

    let rows = query(&db, user_id, 10, 10, true)?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].location, "wrld_home:12345");
    Ok(())
}

#[test]
fn app_notifications_list_with_their_message_key_and_can_be_deleted() -> Result<(), Error> {
    let (_dir, db) = test_db("app-notifications")?;
    let user_id = "usr_owner";
    crate::realtime::write_realtime_batch(
        &db,
        &crate::ownership::OwnerId::new(user_id),
        &crate::realtime::RealtimePersistenceBatch {
            app_notification_upserts: vec![AppNotification {
                id: "groupChange:grp_1:2026-10-30T00:00:00Z".into(),
                created_at: "2026-10-30T00:00:00Z".into(),
                r#type: "groupChange".into(),
                subject_id: "grp_1".into(),
                subject_name: "Club".into(),
                image_url: "https://example.test/icon.png".into(),
                message_key: "notifications.group_member_roles".into(),
                message_params: [("roles".to_string(), "Staff".to_string())].into(),
            }],
            ..Default::default()
        },
    )?;
    add_v1(
        &db,
        user_id,
        "legacy_invite",
        "2026-09-01T00:00:00Z",
        "invite",
    )?;

    let rows = query(&db, user_id, 10, 10, true)?;
    assert_eq!(rows.len(), 2);
    let app = &rows[0];
    assert_eq!(app.r#type, "groupChange");
    assert_eq!(app.sender_user_id, "grp_1");
    assert_eq!(app.sender_username, "Club");
    assert_eq!(
        app.details,
        json!({
            "messageKey": "notifications.group_member_roles",
            "messageParams": { "roles": "Staff" }
        })
    );

    let filtered = notification_list_query(
        &db,
        NotificationListQueryInput {
            vrcc_kinds: Vec::new(),
            vrcc_other: false,
            user_id: user_id.into(),
            search: "club".into(),
            source: String::new(),
            filters: vec!["groupChange".into()],
            per_table_limit: 10,
            limit: 10,
            include_unseen: true,
            before_created_at: String::new(),
            before_id: String::new(),
            after_created_at: String::new(),
            after_id: String::new(),
        },
    )?;
    assert_eq!(filtered.len(), 1);

    notification_delete(&db, user_id.into(), app.id.clone())?;
    assert_eq!(query(&db, user_id, 10, 10, true)?.len(), 1);
    Ok(())
}

/// 星遇搜索必须在数据库限页之前筛选，不能只搜索默认最新的 500 条。
#[test]
fn vrcc_event_filtered_substring_search_reaches_old_history_and_isolates_accounts(
) -> Result<(), Error> {
    let (_dir, db) = test_db("vrcc-history-search")?;
    let owner = "usr_owner_a";
    let other_owner = "usr_owner_b";
    let vrcc_kinds = ["cross", "link"];

    // 同类型的新记录也填满窗口：只把 type 提前到 SQL、仍在限页后搜索也会失败。
    for index in 0..501 {
        notification_add_v2(
            &db,
            owner.into(),
            json!({
                "id": format!("vrcc_recent_{index:04}"),
                "createdAt": "2026-09-01T00:00:00Z",
                "type": "vrcc.notice",
                "source": "vrcc",
                "eventKind": if index % 2 == 0 { "cross" } else { "today" },
                "message": "recent unrelated notice",
                "seen": true
            }),
        )?;
    }
    for (account, id, kind, message) in [
        (
            owner,
            "vrcc_old_notice",
            "cross",
            "before MiXeDNeEdLe after",
        ),
        (owner, "vrcc_old_link", "link", "prefix mixedneedle suffix"),
        // 同 id 在另一账号中仍是独立的一行；额外 id 可发现跨账号合并泄漏。
        (
            other_owner,
            "vrcc_old_notice",
            "cross",
            "other MIXEDNEEDLE account",
        ),
        (
            other_owner,
            "vrcc_other_link",
            "link",
            "other MixedNeedle link",
        ),
    ] {
        notification_add_v2(
            &db,
            account.into(),
            json!({
                "id": id,
                "createdAt": "2026-01-01T00:00:00Z",
                "type": "vrcc.notice",
                "source": "vrcc",
                "eventKind": kind,
                "message": message,
                "seen": true
            }),
        )?;
    }
    add_v1(
        &db,
        owner,
        "vrchat_v1",
        "2026-10-01T00:00:00Z",
        "before MixedNeedle after",
    )?;
    // 复用 v2 辅助函数，让同一关键词出现在真实 VRChat invite 的 message/title 中。
    add_v2(
        &db,
        owner,
        "vrchat_MixedNeedle",
        "2026-10-01T00:00:01Z",
        true,
        "",
    )?;

    let search_rows = |account: &str, search: &str, kinds: &[&str]| {
        notification_list_query(
            &db,
            NotificationListQueryInput {
                vrcc_kinds: kinds.iter().map(|kind| (*kind).into()).collect(),
                vrcc_other: false,
                user_id: account.into(),
                search: search.into(),
                source: if kinds.is_empty() { "" } else { "vrcc" }.into(),
                filters: Vec::new(),
                // 使用实际默认值（500），而不是用人为缩小的窗口代替。
                per_table_limit: 0,
                limit: 0,
                include_unseen: false,
                before_created_at: String::new(),
                before_id: String::new(),
                after_created_at: String::new(),
                after_id: String::new(),
            },
        )
    };
    let row_ids = |rows: &[NotificationListItemOutput]| {
        rows.iter().map(|row| row.id.clone()).collect::<Vec<_>>()
    };

    let latest = query(&db, owner, 0, 0, false)?;
    assert_eq!(latest.len(), 500);
    assert!(!latest.iter().any(|row| row.id.starts_with("vrcc_old_")));
    let type_only = search_rows(owner, "", &vrcc_kinds)?;
    assert_eq!(type_only.len(), 253);
    assert!(type_only
        .iter()
        .all(|row| matches!(row.event_kind.as_str(), "cross" | "link")));

    // 两端都有额外文字，证明是子串而非全字匹配；三种输入大小写结果一致。
    for search in ["mixedneedle", "MIXEDNEEDLE", "MiXeDnEeDlE"] {
        let rows = search_rows(owner, search, &vrcc_kinds)?;
        assert_eq!(
            row_ids(&rows),
            vec!["vrcc_old_notice", "vrcc_old_link"],
            "search={search}"
        );
        assert!(rows.iter().all(|row| row.seen && row.version == 2));
    }
    // 无 type 筛选时同关键词 VRChat 记录确实命中，避免排除断言空有表象。
    assert_eq!(
        row_ids(&search_rows(owner, "mixedneedle", &[])?),
        vec![
            "vrchat_MixedNeedle",
            "vrchat_v1",
            "vrcc_old_notice",
            "vrcc_old_link"
        ]
    );
    assert_eq!(
        row_ids(&search_rows(owner, "mixedneedle", &["link"])?),
        vec!["vrcc_old_link"]
    );
    assert_eq!(
        row_ids(&search_rows(other_owner, "mixedneedle", &vrcc_kinds)?),
        vec!["vrcc_other_link", "vrcc_old_notice"]
    );
    assert_eq!(
        search_rows(other_owner, "mixedneedle", &["cross"])?[0].message,
        "other MIXEDNEEDLE account"
    );
    Ok(())
}

fn search_query_input(owner: &str, search: &str, page_size: i64) -> NotificationListQueryInput {
    NotificationListQueryInput {
        vrcc_kinds: Vec::new(),
        vrcc_other: false,
        user_id: owner.into(),
        search: search.into(),
        source: String::new(),
        per_table_limit: page_size,
        limit: page_size,
        filters: Vec::new(),
        include_unseen: false,
        before_created_at: String::new(),
        before_id: String::new(),
        after_created_at: String::new(),
        after_id: String::new(),
    }
}

#[test]
fn source_filters_all_tables_before_limit_and_walks_unknown_types_in_both_directions(
) -> Result<(), Error> {
    let (_dir, db) = test_db("source-history-pages")?;
    let owner = "usr_owner";
    let at = "2026-04-04T00:00:00Z";
    let mut expected_vrchat = Vec::new();
    let mut expected_vrcc = Vec::new();
    for index in 0..4 {
        for (source, kind) in [
            (
                "chat",
                ["future.vrchat", "vrccXfuture", "vrcc", "unknown"][index],
            ),
            ("cc", "vrcc.future.kind"),
        ] {
            for table in ["v1", "v2", "app"] {
                // 各表都投影存储的来源，来源不依赖 ID 字符串。
                let id = format!("n{index}_{source}_{table}");
                match table {
                    "v1" => notification_add_v1(
                        &db,
                        owner.into(),
                        json!({
                            "id": id, "created_at": at, "type": kind, "message": "needle"
                        }),
                    )?,
                    "v2" => notification_add_v2(
                        &db,
                        owner.into(),
                        json!({
                            "id": id, "createdAt": at, "type": kind, "message": "needle", "seen": true
                        }),
                    )?,
                    _ => {
                        add_app(&db, owner, &id, at)?;
                        db.execute_non_query(
                            &format!("UPDATE usrowner_app_notification_log SET type = '{kind}' WHERE id = '{id}'"),
                            &Default::default(),
                        )?;
                    }
                }
                if source == "chat" {
                    expected_vrchat.push(id);
                } else {
                    let suffix = match table {
                        "v1" => "notifications",
                        "v2" => "notifications_v2",
                        _ => "app_notification_log",
                    };
                    db.execute_non_query(
                        &format!("UPDATE usrowner_{suffix} SET type = 'vrcc.notice', source = 'vrcc', event_kind = 'unknown' WHERE id = '{id}'"),
                        &Default::default(),
                    )?;
                    expected_vrcc.push(id);
                }
            }
        }
    }
    assert_eq!(query(&db, owner, 100, 100, false)?.len(), 24);
    for (source, mut expected) in [("vrchat", expected_vrchat), ("vrcc", expected_vrcc)] {
        expected.sort_by(|a, b| b.cmp(a));
        for after in [false, true] {
            let mut cursor_at = if after {
                "2025-01-01T00:00:00Z".to_string()
            } else {
                String::new()
            };
            let mut cursor_id = String::new();
            let mut collected = Vec::new();
            for _ in 0..10 {
                let mut input = search_query_input(owner, "", 2);
                input.source = source.into();
                if after {
                    input.after_created_at = cursor_at.clone();
                    input.after_id = cursor_id.clone();
                } else {
                    input.before_created_at = cursor_at.clone();
                    input.before_id = cursor_id.clone();
                }
                let rows = notification_list_query(&db, input)?;
                if rows.is_empty() {
                    break;
                }
                assert_eq!(
                    rows.len(),
                    2,
                    "excluded rows must not consume a page: {source}, after={after}"
                );
                assert!(rows.iter().all(|row| row.source == source));
                let cursor = if after {
                    &rows[0]
                } else {
                    rows.last().unwrap()
                };
                cursor_at = cursor.created_at.clone();
                cursor_id = cursor.id.clone();
                if after {
                    collected.extend(rows.into_iter().rev().map(|row| row.id));
                } else {
                    collected.extend(rows.into_iter().map(|row| row.id));
                }
            }
            if after {
                collected.reverse();
            }
            assert_eq!(collected, expected, "source={source}, after={after}");
        }
    }
    Ok(())
}

#[test]
fn source_condition_also_filters_unseen_expansion_and_combines_with_search_and_types(
) -> Result<(), Error> {
    let (_dir, db) = test_db("source-unseen")?;
    let owner = "usr_owner";
    for index in 0..4 {
        for kind in ["unknown.vrchat", "vrcc.future.kind"] {
            notification_add_v2(
                &db,
                owner.into(),
                json!({
                    "id": format!("{kind}_{index}"), "createdAt": "2026-04-04T00:00:00Z",
                    "type": if kind == "unknown.vrchat" { kind } else { "vrcc.notice" },
                    "source": if kind == "unknown.vrchat" { "vrchat" } else { "vrcc" },
                    "eventKind": "future.kind", "message": if index == 0 { "unrelated" } else { "needle" }, "seen": false
                }),
            )?;
        }
    }
    for (source, kind) in [("vrchat", "unknown.vrchat"), ("vrcc", "vrcc.notice")] {
        let mut input = search_query_input(owner, "needle", 1);
        input.source = source.into();
        input.limit = 50;
        input.include_unseen = true;
        assert!(matches!(
            notification_list_query(&db, input),
            Err(Error::InvalidData(_))
        ));
        let mut input = search_query_input(owner, "needle", 50);
        input.source = source.into();
        input.include_unseen = true;
        let rows = notification_list_query(&db, input)?;
        assert_eq!(rows.len(), 3);
        assert!(rows
            .iter()
            .all(|row| row.r#type == kind && row.message == "needle"));
        let mut input = search_query_input(owner, "needle", 10);
        input.source = source.into();
        input.filters = vec![kind.into()];
        assert_eq!(notification_list_query(&db, input)?.len(), 3);
        let mut input = search_query_input(owner, "needle", 10);
        input.source = source.into();
        input.filters = vec![if source == "vrchat" {
            "vrcc.notice".into()
        } else {
            "unknown.vrchat".into()
        }];
        assert!(notification_list_query(&db, input)?.is_empty());
    }
    for kind in ["about", "today", ""] {
        notification_add_v2(
            &db,
            owner.into(),
            json!({
                "id": format!("extra-{kind}"), "createdAt": "2026-04-04T00:00:00Z",
                "type": "vrcc.notice", "source": "vrcc", "eventKind": kind,
                "message": "needle"
            }),
        )?;
    }
    let mut other = search_query_input(owner, "needle", 10);
    other.source = "vrcc".into();
    other.vrcc_kinds = vec!["about".into()];
    other.vrcc_other = true;
    let others = notification_list_query(&db, other)?;
    assert_eq!(others.len(), 5);
    assert!(!others.iter().any(|row| row.event_kind == "today"));

    for source in ["all", "VRChat", " vrchat ", "vrcc%", "vrcc_"] {
        let mut input = search_query_input(owner, "", 10);
        input.source = source.into();
        assert!(
            matches!(notification_list_query(&db, input), Err(Error::InvalidData(message)) if message.contains("source"))
        );
    }
    Ok(())
}

#[test]
fn search_json_noise_cannot_fill_pages_before_readable_matches() -> Result<(), Error> {
    let (_dir, db) = test_db("search-json-noise")?;
    let owner = "usr_owner";
    for index in 0..600 {
        notification_add_v2(
            &db,
            owner.into(),
            json!({
                "id": format!("noise_{index:04}"),
                "createdAt": "2026-09-01T00:00:00Z", "type": "vrcc.notice",
                "message": "unrelated", "seen": true,
                "details": { "imageUrl": "https://example.test/needle.png" },
                "data": { "imageUrl": "https://example.test/needle.png" }
            }),
        )?;
    }
    for index in 0..40 {
        notification_add_v2(
            &db,
            owner.into(),
            json!({
                "id": format!("match_{index:04}"),
                "createdAt": "2026-01-01T00:00:00Z", "type": "vrcc.notice",
                "message": "before NeEdLe after", "seen": true
            }),
        )?;
    }
    let default_page = notification_list_query(&db, search_query_input(owner, "needle", 0))?;
    assert_eq!(
        default_page.len(),
        40,
        "600 JSON-only hits must not hide 40 body hits"
    );
    for after in [false, true] {
        let mut input = search_query_input(owner, "needle", 20);
        if after {
            input.after_created_at = "2025-01-01T00:00:00Z".into();
        }
        let mut collected = Vec::new();
        let mut page_lengths = Vec::new();
        for _ in 0..4 {
            let page = notification_list_query(
                &db,
                NotificationListQueryInput {
                    before_created_at: input.before_created_at.clone(),
                    before_id: input.before_id.clone(),
                    after_created_at: input.after_created_at.clone(),
                    after_id: input.after_id.clone(),
                    ..search_query_input(owner, "needle", 20)
                },
            )?;
            page_lengths.push(page.len());
            if let Some(cursor) = if after { page.first() } else { page.last() } {
                if after {
                    input.after_created_at = cursor.created_at.clone();
                    input.after_id = cursor.id.clone();
                } else {
                    input.before_created_at = cursor.created_at.clone();
                    input.before_id = cursor.id.clone();
                }
            }
            collected.extend(page.iter().map(|row| row.id.clone()));
            // 前端遇到短页即结束，回归必须证明不会提早结束。
            if page.len() < 20 {
                break;
            }
        }
        assert_eq!(page_lengths, vec![20, 20, 0], "after={after}");
        collected.sort();
        assert_eq!(
            collected,
            (0..40).map(|i| format!("match_{i:04}")).collect::<Vec<_>>()
        );
    }
    Ok(())
}

#[test]
fn search_like_metacharacters_are_literal_before_limit_for_all_sources() -> Result<(), Error> {
    let (_dir, db) = test_db("search-literal")?;
    for (index, needle) in ["a%b", "a_b", "a\\b"].iter().enumerate() {
        let owner = format!("usr_literal_{index}");
        for i in 0..30 {
            add_v1(
                &db,
                &owner,
                &format!("noise_v1_{i}"),
                "2026-09-01T00:00:00Z",
                "ordinary aXb body",
            )?;
            notification_add_v2(
                &db,
                owner.clone(),
                json!({
                    "id": format!("noise_v2_{i}"), "createdAt": "2026-09-01T00:00:00Z",
                    "type": "invite", "message": "ordinary aXb body", "seen": true
                }),
            )?;
            add_app(
                &db,
                &owner,
                &format!("noise_app_{i}"),
                "2026-09-01T00:00:00Z",
            )?;
        }
        add_v1(
            &db,
            &owner,
            "match_v1",
            "2026-01-01T00:00:00Z",
            &format!("body {needle} text"),
        )?;
        notification_add_v2(
            &db,
            owner.clone(),
            json!({
                "id": "match_v2", "createdAt": "2026-01-01T00:00:00Z", "type": "invite",
                "details": { "worldName": format!("world {needle} text") }, "seen": true
            }),
        )?;
        crate::realtime::write_realtime_batch(
            &db,
            &crate::ownership::OwnerId::new(&owner),
            &crate::realtime::RealtimePersistenceBatch {
                app_notification_upserts: vec![AppNotification {
                    id: "match_app".into(),
                    created_at: "2026-01-01T00:00:00Z".into(),
                    r#type: "groupChange".into(),
                    subject_id: "grp_literal".into(),
                    subject_name: format!("club {needle} text"),
                    image_url: String::new(),
                    message_key: "notifications.group_left".into(),
                    message_params: Default::default(),
                }],
                ..Default::default()
            },
        )?;
        let rows = notification_list_query(&db, search_query_input(&owner, needle, 3))?;
        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["match_v2", "match_v1", "match_app"],
            "needle={needle}"
        );
    }
    Ok(())
}

#[test]
fn search_only_fixed_fields_and_unseen_expansion_share_the_same_contract() -> Result<(), Error> {
    let (_dir, db) = test_db("search-fixed-fields")?;
    let owner = "usr_owner";
    for (index, field) in [
        "worldName",
        "worldId",
        "inviteMessage",
        "requestMessage",
        "responseMessage",
    ]
    .iter()
    .enumerate()
    {
        let mut details = json!({});
        details[*field] = json!("readable needle text");
        notification_add_v2(
            &db,
            owner.into(),
            json!({
                "id": format!("details_{index}"), "createdAt": "2026-01-01T00:00:00Z",
                "type": "invite", "details": details, "seen": false
            }),
        )?;
    }
    for (id, value) in [
        (
            "group",
            json!({"data": {"groupName": "readable needle text"}}),
        ),
        ("title", json!({"title": "readable needle text"})),
        ("sender", json!({"senderUsername": "readable needle text"})),
        ("sender_id", json!({"senderUserId": "usr_needle"})),
        ("type", json!({"type": "needle.type"})),
        ("link_text", json!({"linkText": "readable needle text"})),
        ("link_url", json!({"link": "https://example.test/needle"})),
        (
            "image_url",
            json!({"imageUrl": "https://example.test/needle"}),
        ),
        ("json_key", json!({"details": {"needle": "unrelated"}})),
        ("unknown_value", json!({"data": {"unknown": "needle"}})),
    ] {
        let mut payload =
            json!({"id": id, "createdAt": "2026-01-01T00:00:00Z", "type": "invite", "seen": false});
        payload
            .as_object_mut()
            .unwrap()
            .extend(value.as_object().unwrap().clone());
        notification_add_v2(&db, owner.into(), payload)?;
    }
    // 历史脏 JSON 不应使 json_extract 整个查询失败。
    add_v2(&db, owner, "dirty", "2026-01-01T00:00:00Z", false, "")?;
    db.execute_non_query(
        "UPDATE usrowner_notifications_v2 SET details = 'not-json', data = '[]' WHERE id = 'dirty'",
        &Default::default(),
    )?;
    let normal = notification_list_query(&db, search_query_input(owner, "needle", 50))?;
    let mut expected = (0..5).map(|i| format!("details_{i}")).collect::<Vec<_>>();
    expected
        .extend(["group", "title", "sender", "sender_id", "type", "link_text"].map(String::from));
    expected.sort_by(|a, b| b.cmp(a));
    assert_eq!(
        normal.iter().map(|row| row.id.clone()).collect::<Vec<_>>(),
        expected
    );
    let expanded = notification_list_query(
        &db,
        NotificationListQueryInput {
            include_unseen: true,
            ..search_query_input(owner, "needle", 1)
        },
    )?;
    // 未读扩展也不能绕过候选窗口合同；扩大最终页时同步扩大每表窗口。
    assert!(matches!(
        notification_list_query(
            &db,
            NotificationListQueryInput {
                include_unseen: true,
                limit: 50,
                ..search_query_input(owner, "needle", 1)
            },
        ),
        Err(Error::InvalidData(_))
    ));
    let expanded_all = notification_list_query(
        &db,
        NotificationListQueryInput {
            include_unseen: true,
            ..search_query_input(owner, "needle", 50)
        },
    )?;
    assert_eq!(expanded.len(), 1);
    assert_eq!(
        expanded_all
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>(),
        expected
    );
    Ok(())
}

#[test]
fn unseen_indicator_matches_frontend_action_required_rules() -> Result<(), Error> {
    let (_dir, db) = test_db("unseen-indicator")?;
    let user_id = "usr_owner";
    add_v1(
        &db,
        user_id,
        "legacy_invite",
        "2026-09-01T00:00:00Z",
        "invite",
    )?;
    assert!(!notification_has_unseen_action_required(&db, user_id)?);

    notification_add_v1(
        &db,
        user_id.into(),
        json!({
            "id": "friend_request",
            "createdAt": "2026-09-01T00:00:01Z",
            "type": "friendRequest",
            "senderUserId": "usr_sender"
        }),
    )?;
    assert!(notification_has_unseen_action_required(&db, user_id)?);

    mark_read(&db, user_id, "friend_request", 1)?;
    assert!(!notification_has_unseen_action_required(&db, user_id)?);

    add_v2(
        &db,
        user_id,
        "unseen_v2",
        "2026-09-01T00:00:02Z",
        false,
        "2099-01-01T00:00:00Z",
    )?;
    assert!(notification_has_unseen_action_required(&db, user_id)?);

    mark_read(&db, user_id, "unseen_v2", 2)?;
    add_v2(
        &db,
        user_id,
        "expired_v2",
        "2026-09-01T00:00:03Z",
        false,
        "2000-01-01T00:00:00Z",
    )?;
    assert!(!notification_has_unseen_action_required(&db, user_id)?);
    Ok(())
}

/// 站外提醒（id 以 `vrcc_` 开头）不该点亮托盘。
///
/// 托盘红点的语义是「有件事在等你处理」。星遇同频的提醒是「有人连向了你」
/// 这类读一眼就好的信息，挂上去会让图标常亮成一盏状态灯；而 v2 表此前对
/// type 完全不设过滤，任何未读行都会命中。
#[test]
fn out_of_app_notices_do_not_light_the_unseen_indicator() -> Result<(), Error> {
    let (_dir, db) = test_db("unseen-indicator-vrcc")?;
    let user_id = "usr_owner";

    add_v2(&db, user_id, "vrcc_42", "2026-09-01T00:00:02Z", false, "")?;
    // 站外提醒是未读、且永不过期，但仍然不算「需要处理」。
    assert!(!notification_has_unseen_action_required(&db, user_id)?);

    // 真正的待办出现时照样要亮。
    add_v2(
        &db,
        user_id,
        "unseen_v2",
        "2026-09-01T00:00:03Z",
        false,
        "2099-01-01T00:00:00Z",
    )?;
    assert!(notification_has_unseen_action_required(&db, user_id)?);

    // 标掉待办之后，只剩站外提醒，红点要灭。
    mark_read(&db, user_id, "unseen_v2", 2)?;
    assert!(!notification_has_unseen_action_required(&db, user_id)?);
    Ok(())
}

#[test]
fn excluded_id_prefixes_are_literal_not_like_patterns() -> Result<(), Error> {
    let (_dir, db) = test_db("unseen-indicator-literal-prefix")?;
    let user_id = "usr_owner";
    let at = "2026-09-01T00:00:00Z";
    add_v2(&db, user_id, "vrcc_42", at, false, "")?;
    assert!(!notification_has_unseen_action_required(&db, user_id)?);

    // '_' 是字面前缀字符，不能吞掉相同位置为 X 的真正待办。
    add_v2(&db, user_id, "vrccX42", at, false, "")?;
    assert!(notification_has_unseen_action_required(&db, user_id)?);
    assert!(notification_has_unseen_action_required_excluding(
        &db,
        user_id,
        &["vrcc_"]
    )?);
    mark_read(&db, user_id, "vrccX42", 2)?;
    assert!(!notification_has_unseen_action_required(&db, user_id)?);

    // 自定义 '%' 前缀同样按字面处理；前缀始终通过参数绑定。
    add_v2(&db, user_id, "notice%42", at, false, "")?;
    assert!(!notification_has_unseen_action_required_excluding(
        &db,
        user_id,
        &["vrcc_", "notice%"]
    )?);
    add_v2(&db, user_id, "noticeX42", at, false, "")?;
    assert!(notification_has_unseen_action_required_excluding(
        &db,
        user_id,
        &["vrcc_", "notice%"]
    )?);
    Ok(())
}

/// 排除前缀由调用方给，空串必须被丢弃。
///
/// 空前缀会匹配所有 id，等于把托盘永久关死——这是最坏的失败方向：
/// 玩家再也看不到任何好友请求的红点，而且不会报错。
#[test]
fn a_blank_excluded_prefix_does_not_disable_the_indicator() -> Result<(), Error> {
    let (_dir, db) = test_db("unseen-indicator-blank-prefix")?;
    let user_id = "usr_owner";

    add_v2(
        &db,
        user_id,
        "unseen_v2",
        "2026-09-01T00:00:02Z",
        false,
        "2099-01-01T00:00:00Z",
    )?;

    assert!(notification_has_unseen_action_required_excluding(
        &db,
        user_id,
        &[""]
    )?);

    // 多个前缀并列时每个各占一个绑定参数，互不吞并。
    add_v2(&db, user_id, "vrcc_7", "2026-09-01T00:00:03Z", false, "")?;
    add_v2(&db, user_id, "other_9", "2026-09-01T00:00:04Z", false, "")?;
    assert!(notification_has_unseen_action_required_excluding(
        &db,
        user_id,
        &["vrcc_", "other_"]
    )?);

    // 只剩被排除的两类时，红点应当灭掉。
    mark_read(&db, user_id, "unseen_v2", 2)?;
    assert!(!notification_has_unseen_action_required_excluding(
        &db,
        user_id,
        &["vrcc_", "other_"]
    )?);
    Ok(())
}

#[test]
fn notification_list_attaches_group_keys_only_to_groupable_rows() -> Result<(), Error> {
    let (_dir, db) = test_db("group-key")?;
    let user_id = "usr_owner";
    add_v1(&db, user_id, "notif_invite", "2026-01-02T12:00:00Z", "join")?;
    notification_add_v2(
        &db,
        user_id.into(),
        json!({
            "id": "notif_announcement",
            "createdAt": "2026-01-02T12:00:00Z",
            "type": "group.announcement",
            "seen": false,
            "senderUserId": "usr_admin",
            "data": { "groupId": "grp_club" },
            "responses": [],
            "details": {}
        }),
    )?;

    let rows = query(&db, user_id, 10, 10, true)?;
    let group_key = |id: &str| {
        rows.iter()
            .find(|row| row.id == id)
            .map(|row| row.group_key.clone())
    };

    assert_eq!(group_key("notif_invite"), Some(None));
    assert_eq!(
        group_key("notif_announcement"),
        Some(Some("group.announcement:grp_club".to_string()))
    );
    Ok(())
}

fn set_stored_key(db: &DatabaseService, suffix: &str, id: &str, key: i64) -> Result<(), Error> {
    db.execute_non_query(
        &format!("UPDATE usrowner_{suffix} SET created_at_ms = @key WHERE id = @id"),
        &crate::common::ParamsBuilder::new()
            .set("key", key)
            .set("id", id)
            .build(),
    )?;
    Ok(())
}

#[test]
fn stored_database_keys_override_display_text_for_merge_and_both_cursor_directions(
) -> Result<(), Error> {
    let (_dir, db) = test_db("stored-key-pages")?;
    let owner = "usr_owner";
    // Each table exceeds the small page window; text order is opposite to DB order.
    let mut expected = Vec::new();
    for i in 0..4 {
        let at = format!("2026-01-0{}T00:00:00Z", 4 - i);
        for (suffix, label) in [
            ("notifications", "a"),
            ("notifications_v2", "b"),
            ("app_notification_log", "c"),
        ] {
            let id = format!("n{i}{label}");
            match label {
                "a" => add_v1(&db, owner, &id, &at, "needle")?,
                "b" => add_v2(&db, owner, &id, &at, true, "")?,
                _ => add_app(&db, owner, &id, &at)?,
            }
            set_stored_key(&db, suffix, &id, 1000 + i * 10)?;
            expected.push(id);
        }
    }
    expected.reverse();
    let full = query(&db, owner, 100, 100, false)?;
    assert_eq!(
        full.iter().map(|r| r.id.clone()).collect::<Vec<_>>(),
        expected
    );
    for row in full {
        let i: i64 = row.id[1..2].parse().unwrap();
        assert_eq!(
            super::parse_notification_epoch_ms(&row.cursor_created_at),
            Some(1000 + i * 10)
        );
        assert_eq!(row.created_at, row.created_at_legacy);
        assert!(row.created_at.starts_with("2026-"));
        assert!(serde_json::to_value(&row)
            .unwrap()
            .get("createdAtMs")
            .is_none());
    }
    for size in [1, 2, 4] {
        for after in [false, true] {
            let mut at = if after {
                "1970-01-01T00:00:00.999Z".into()
            } else {
                String::new()
            };
            let mut id = String::new();
            let mut collected = Vec::new();
            for _ in 0..20 {
                let mut input = search_query_input(owner, "", size);
                if after {
                    input.after_created_at = at.clone();
                    input.after_id = id.clone();
                } else {
                    input.before_created_at = at.clone();
                    input.before_id = id.clone();
                }
                let rows = notification_list_query(&db, input)?;
                if rows.is_empty() {
                    break;
                }
                let cursor = if after {
                    rows.first().unwrap()
                } else {
                    rows.last().unwrap()
                };
                at = cursor.cursor_created_at.clone();
                id = cursor.id.clone();
                if after {
                    collected.extend(rows.into_iter().rev().map(|r| r.id));
                } else {
                    collected.extend(rows.into_iter().map(|r| r.id));
                }
            }
            if after {
                collected.reverse();
            }
            assert_eq!(collected, expected, "size={size}, after={after}");
        }
    }
    Ok(())
}

#[test]
fn stored_key_stays_with_winning_v2_and_unseen_search_source_projection() -> Result<(), Error> {
    let (_dir, db) = test_db("stored-key-precedence")?;
    let owner = "usr_owner";
    add_app(&db, owner, "shared", "2029-01-01T00:00:00Z")?;
    add_v1(&db, owner, "shared", "2028-01-01T00:00:00Z", "needle")?;
    notification_add_v2(
        &db,
        owner.into(),
        json!({"id":"shared", "createdAt":"bad-display", "type":"vrcc.notice", "source":"vrcc", "message":"needle", "seen":false}),
    )?;
    add_v1(&db, owner, "other", "2020-01-01T00:00:00Z", "needle")?;
    set_stored_key(&db, "app_notification_log", "shared", 9000)?;
    set_stored_key(&db, "notifications", "shared", 8000)?;
    set_stored_key(&db, "notifications_v2", "shared", 1000)?;
    set_stored_key(&db, "notifications", "other", 2000)?;
    let rows = query(&db, owner, 10, 10, true)?;
    assert_eq!(
        rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        ["other", "shared"]
    );
    assert_eq!(rows[1].version, 2);
    assert_eq!(rows[1].created_at, "bad-display");
    assert_eq!(
        super::parse_notification_epoch_ms(&rows[1].cursor_created_at),
        Some(1000)
    );
    let mut input = search_query_input(owner, "needle", 10);
    input.source = "vrcc".into();
    input.include_unseen = true;
    let rows = notification_list_query(&db, input)?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "shared");
    assert_eq!(
        super::parse_notification_epoch_ms(&rows[0].cursor_created_at),
        Some(1000)
    );
    Ok(())
}

#[test]
fn corrupt_winning_versions_do_not_revive_older_duplicate_ids() -> Result<(), Error> {
    for suffix in ["notifications", "notifications_v2"] {
        for value in ["NULL", "'bad-key'", "1.5", "9223372036854775807"] {
            let (_dir, db) = test_db("invalid-winning-key")?;
            add_app(&db, "usr_owner", "shared", "2026-01-01T00:00:00Z")?;
            add_v1(&db, "usr_owner", "shared", "2026-01-01T00:00:00Z", "needle")?;
            if suffix == "notifications_v2" {
                add_v2(
                    &db,
                    "usr_owner",
                    "shared",
                    "2026-01-01T00:00:00Z",
                    false,
                    "",
                )?;
            }
            db.execute_non_query(
                &format!("ALTER TABLE usrowner_{suffix} RENAME TO old_keys"),
                &Default::default(),
            )?;
            db.execute_non_query(
                &format!("CREATE TABLE usrowner_{suffix} AS SELECT * FROM old_keys"),
                &Default::default(),
            )?;
            db.execute_non_query("DROP TABLE old_keys", &Default::default())?;
            db.execute_non_query(
                &format!("UPDATE usrowner_{suffix} SET created_at_ms = {value}"),
                &Default::default(),
            )?;
            assert!(
                query(&db, "usr_owner", 10, 10, true)?.is_empty(),
                "{suffix}: {value}"
            );
            let pending = super::notification_pending_query(
                &db,
                vrcx_0_contracts::notifications::NotificationPendingQueryInput {
                    user_id: "usr_owner".into(),
                    limit: 10,
                    before_created_at: String::new(),
                    before_id: String::new(),
                    after_created_at: String::new(),
                    after_id: String::new(),
                },
            )?;
            assert!(pending.rows.is_empty());
            assert_eq!(pending.total_count, 0);
            let diagnostics = super::notification_diagnostics_query(
                &db,
                vrcx_0_contracts::notification_diagnostics::NotificationDiagnosticsQueryInput {
                    user_id: "usr_owner".into(),
                },
            )?;
            assert_eq!(diagnostics.by_source.vrchat.total_count, 1);
        }
    }
    Ok(())
}

#[test]
fn selected_corrupt_database_keys_are_excluded_and_counted_in_diagnostics() -> Result<(), Error> {
    for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
        for value in ["NULL", "'bad-key'", "1.5", "9223372036854775807"] {
            let (_dir, db) = test_db("stored-key-corruption")?;
            add_v1(&db, "usr_owner", "v1", "2026-01-01T00:00:00Z", "legacy")?;
            add_v2(&db, "usr_owner", "v2", "2026-01-01T00:00:00Z", false, "")?;
            add_app(&db, "usr_owner", "app", "2026-01-01T00:00:00Z")?;
            // Model legacy nullable columns without touching production schema/migrations.
            db.execute_non_query(
                &format!("ALTER TABLE usrowner_{suffix} RENAME TO old_keys"),
                &Default::default(),
            )?;
            db.execute_non_query(
                &format!("CREATE TABLE usrowner_{suffix} AS SELECT * FROM old_keys"),
                &Default::default(),
            )?;
            db.execute_non_query("DROP TABLE old_keys", &Default::default())?;
            db.execute_non_query(
                &format!("UPDATE usrowner_{suffix} SET created_at_ms = {value}"),
                &Default::default(),
            )?;
            let rows = query(&db, "usr_owner", 10, 10, true)?;
            assert_eq!(rows.len(), 2, "{suffix}: {value}");
            // Invalid keys must be removed before the candidate LIMIT, not after a short page.
            let first = query(&db, "usr_owner", 1, 1, false)?;
            assert_eq!(first.len(), 1, "{suffix}: {value}");
            let mut next = search_query_input("usr_owner", "", 1);
            next.before_created_at = first[0].cursor_created_at.clone();
            next.before_id = first[0].id.clone();
            assert_eq!(notification_list_query(&db, next)?.len(), 1);
            let diagnostics = super::notification_diagnostics_query(
                &db,
                vrcx_0_contracts::notification_diagnostics::NotificationDiagnosticsQueryInput {
                    user_id: "usr_owner".into(),
                },
            )?;
            assert_eq!(
                diagnostics.by_source.vrchat.total_count, 1,
                "{suffix}: {value}"
            );
        }
    }
    Ok(())
}
