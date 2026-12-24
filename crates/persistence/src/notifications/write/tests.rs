use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde_json::{json, Value};

use crate::common::{strict_row_i64, ParamsBuilder};
use crate::database::DatabaseService;

use super::*;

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
            "vrcx-0-notification-write-{name}-{}-{nonce}",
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

fn rows_by_id(db: &DatabaseService, sql: &str, id: &str) -> Result<Vec<Vec<Value>>, Error> {
    db.execute(sql, &ParamsBuilder::new().set("id", id).build())
}

fn add_version_pair(db: &DatabaseService, user_id: &str, id: &str) -> Result<(), Error> {
    notification_add_v1(
        db,
        user_id.to_string(),
        json!({
            "id": id,
            "created_at": "2026-05-15T00:00:00Z",
            "type": "invite",
            "message": "Legacy invite"
        }),
    )?;
    notification_add_v2(
        db,
        user_id.to_string(),
        json!({
            "id": id,
            "createdAt": "2026-05-15T00:01:00Z",
            "type": "invite",
            "message": "Current invite"
        }),
    )
}

#[test]
fn notification_epoch_keys_follow_insert_upsert_and_patch_without_changing_text(
) -> Result<(), Error> {
    let (_dir, db) = test_db("epoch-write")?;
    let at = "2026-04-04T08:00:00.1239+08:00";
    notification_add_v1(
        &db,
        "usr_self".into(),
        json!({"id":"v1", "created_at":at, "type":"invite"}),
    )?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({"id":"v2", "createdAt":at, "type":"invite", "seen":true}),
    )?;
    crate::realtime::write_realtime_batch(
        &db,
        &crate::ownership::OwnerId::new("usr_self"),
        &crate::realtime::RealtimePersistenceBatch {
            app_notification_upserts: vec![AppNotification {
                id: "app".into(),
                created_at: at.into(),
                r#type: "groupChange".into(),
                subject_id: String::new(),
                subject_name: String::new(),
                image_url: String::new(),
                message_key: "test".into(),
                message_params: Default::default(),
            }],
            ..Default::default()
        },
    )?;
    for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
        let rows = db.execute(
            &format!("SELECT created_at, created_at_ms FROM usrself_{suffix}"),
            &Default::default(),
        )?;
        assert_eq!(rows[0][0], at);
        assert_eq!(rows[0][1], 1_775_260_800_123_i64);
    }
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({"id":"v2", "createdAt":"2026-04-04T00:00:00.9999Z", "type":"invite"}),
    )?;
    crate::realtime::write_realtime_batch(
        &db,
        &crate::ownership::OwnerId::new("usr_self"),
        &crate::realtime::RealtimePersistenceBatch {
            notification_v2_updates: vec![NotificationV2Update {
                id: "v2".into(),
                received_at: at.into(),
                updates: json!({"createdAt":"1969-12-31T23:59:59.9999Z"}),
            }],
            ..Default::default()
        },
    )?;
    let rows = db.execute(
        "SELECT created_at, created_at_ms, seen FROM usrself_notifications_v2",
        &Default::default(),
    )?;
    assert_eq!(rows[0][0], "1969-12-31T23:59:59.9999Z");
    assert_eq!(rows[0][1], -1);
    assert_eq!(rows[0][2], 1);
    Ok(())
}

#[test]
fn notification_add_v1_maps_legacy_fields_and_preserves_the_first_insert() -> Result<(), Error> {
    let (_dir, db) = test_db("v1-insert")?;

    notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": " notif_v1 ",
            "createdAt": "2026-05-15T00:00:00Z",
            "type": "invite",
            "senderUserId": "usr_sender",
            "senderUsername": "Sender",
            "receiverUserId": "usr_self",
            "message": "Join me",
            "imageUrl": "https://images.example/fallback.png",
            "$isExpired": true,
            "details": {
                "worldId": "wrld_invite",
                "worldName": "Invite World",
                "imageUrl": "https://images.example/details.png",
                "inviteMessage": "Invite text",
                "requestMessage": "Request text",
                "responseMessage": "Response text"
            }
        }),
    )?;
    notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": "notif_v1",
            "created_at": "2026-05-16T00:00:00Z",
            "type": "friendRequest",
            "message": "Replacement must be ignored"
        }),
    )?;
    notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": "notif_fallback",
            "created_at": "2026-05-16T00:01:00Z",
            "type": "invite",
            "imageUrl": "https://images.example/fallback.png"
        }),
    )?;

    let rows = rows_by_id(
        &db,
        concat!(
            "SELECT created_at, type, sender_user_id, sender_username, receiver_user_id, ",
            "message, world_id, world_name, image_url, invite_message, request_message, ",
            "response_message, expired, seen FROM usrself_notifications WHERE id = @id"
        ),
        "notif_v1",
    )?;
    assert_eq!(
        rows,
        vec![vec![
            json!("2026-05-15T00:00:00Z"),
            json!("invite"),
            json!("usr_sender"),
            json!("Sender"),
            json!("usr_self"),
            json!("Join me"),
            json!("wrld_invite"),
            json!("Invite World"),
            json!("https://images.example/details.png"),
            json!("Invite text"),
            json!("Request text"),
            json!("Response text"),
            json!(1),
            json!(1),
        ]]
    );
    let fallback = rows_by_id(
        &db,
        "SELECT image_url FROM usrself_notifications WHERE id = @id",
        "notif_fallback",
    )?;
    assert_eq!(fallback[0][0], json!("https://images.example/fallback.png"));

    let error = notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": "missing_type",
            "created_at": "2026-05-15T00:00:00Z"
        }),
    )
    .unwrap_err();
    assert!(matches!(error, Error::Custom(_)));
    let blank_id_error = notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": "   ",
            "created_at": "2026-05-15T00:00:00Z",
            "type": "invite"
        }),
    )
    .unwrap_err();
    assert!(matches!(blank_id_error, Error::Custom(_)));
    Ok(())
}

#[test]
fn friend_request_sync_reconciles_complete_remote_lists_and_revives_current_rows(
) -> Result<(), Error> {
    let (_dir, db) = test_db("friend-request-sync")?;
    for (id, type_name) in [
        ("stale-visible", "friendRequest"),
        ("current-visible", "friendRequest"),
        ("stale-hidden", "ignoredFriendRequest"),
    ] {
        notification_add_v1(
            &db,
            "usr_self".into(),
            json!({
                "id": id,
                "createdAt": "2026-05-15T00:00:00Z",
                "type": type_name,
                "message": "stale",
                "$isExpired": true
            }),
        )?;
    }

    notification_friend_requests_sync(
        &db,
        "usr_self".into(),
        vec![json!({
            "id": "current-visible",
            "createdAt": "2026-05-16T00:00:00Z",
            "type": "friendRequest",
            "message": "current"
        })],
        true,
        vec![json!({
            "id": "current-hidden",
            "createdAt": "2026-05-17T00:00:00Z",
            "type": "ignoredFriendRequest",
            "message": "hidden"
        })],
        true,
    )?;

    let rows = db.execute(
        concat!(
            "SELECT id, type, message, expired FROM usrself_notifications ",
            "WHERE type IN ('friendRequest', 'ignoredFriendRequest') ORDER BY id"
        ),
        &Default::default(),
    )?;
    assert_eq!(
        rows,
        vec![
            vec![
                json!("current-hidden"),
                json!("ignoredFriendRequest"),
                json!("hidden"),
                json!(0)
            ],
            vec![
                json!("current-visible"),
                json!("friendRequest"),
                json!("current"),
                json!(0)
            ],
            vec![
                json!("stale-hidden"),
                json!("ignoredFriendRequest"),
                json!("stale"),
                json!(1)
            ],
            vec![
                json!("stale-visible"),
                json!("friendRequest"),
                json!("stale"),
                json!(1)
            ],
        ]
    );
    Ok(())
}

#[test]
fn friend_request_sync_keeps_missing_rows_when_remote_pages_are_truncated() -> Result<(), Error> {
    let (_dir, db) = test_db("friend-request-sync-truncated")?;
    notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": "possibly-unfetched",
            "createdAt": "2026-05-15T00:00:00Z",
            "type": "friendRequest"
        }),
    )?;

    notification_friend_requests_sync(
        &db,
        "usr_self".into(),
        Vec::new(),
        false,
        Vec::new(),
        false,
    )?;

    let rows = rows_by_id(
        &db,
        "SELECT expired FROM usrself_notifications WHERE id = @id",
        "possibly-unfetched",
    )?;
    assert_eq!(rows[0][0], json!(0));
    Ok(())
}

#[test]
fn notification_add_v2_accepts_aliases_defaults_json_and_replaces_existing_rows(
) -> Result<(), Error> {
    let (_dir, db) = test_db("v2-replace")?;

    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id": " notif_v2 ",
            "createdAt": "2026-05-15T00:01:00Z",
            "updatedAt": "2026-05-15T00:02:00Z",
            "expiresAt": "2026-05-16T00:01:00Z",
            "type": "friendRequest",
            "link": "https://vrchat.com/home/user/usr_sender",
            "linkText": "Open user",
            "message": "Add me",
            "title": "Friend request",
            "imageUrl": "https://images.example/v2.png",
            "seen": true,
            "senderUserId": "usr_sender",
            "senderUsername": "Sender",
            "data": { "groupName": "Group Alpha" },
            "responses": [{ "type": "accept" }],
            "details": { "worldId": "wrld_v2" }
        }),
    )?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id": "notif_v2",
            "created_at": "2026-05-17T00:01:00Z",
            "updated_at": "2026-05-17T00:02:00Z",
            "expires_at": "2026-05-18T00:01:00Z",
            "type": "invite",
            "link_text": "Open world",
            "message": "Replacement",
            "image_url": "https://images.example/replacement.png",
            "sender_user_id": "usr_replacement",
            "sender_username": "Replacement Sender"
        }),
    )?;

    let rows = rows_by_id(
        &db,
        concat!(
            "SELECT created_at, updated_at, expires_at, type, link, link_text, message, title, ",
            "image_url, seen, sender_user_id, sender_username, data, responses, details ",
            "FROM usrself_notifications_v2 WHERE id = @id"
        ),
        "notif_v2",
    )?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0][0], json!("2026-05-17T00:01:00Z"));
    assert_eq!(rows[0][1], json!("2026-05-17T00:02:00Z"));
    assert_eq!(rows[0][2], json!("2026-05-18T00:01:00Z"));
    assert_eq!(rows[0][3], json!("invite"));
    assert_eq!(rows[0][4], Value::Null);
    assert_eq!(rows[0][5], json!("Open world"));
    assert_eq!(rows[0][6], json!("Replacement"));
    assert_eq!(rows[0][7], Value::Null);
    assert_eq!(rows[0][8], json!("https://images.example/replacement.png"));
    assert_eq!(rows[0][9], json!(1));
    assert_eq!(rows[0][10], json!("usr_replacement"));
    assert_eq!(rows[0][11], json!("Replacement Sender"));
    assert_eq!(
        serde_json::from_str::<Value>(rows[0][12].as_str().unwrap())?,
        json!({})
    );
    assert_eq!(
        serde_json::from_str::<Value>(rows[0][13].as_str().unwrap())?,
        json!([])
    );
    assert_eq!(
        serde_json::from_str::<Value>(rows[0][14].as_str().unwrap())?,
        json!({})
    );

    let count = db.execute(
        "SELECT COUNT(*) FROM usrself_notifications_v2",
        &Default::default(),
    )?;
    assert_eq!(count[0][0], json!(1));

    notification_add_v2(&db, "usr_self".into(), json!({ "id": "   " }))?;
    let blank = db.execute(
        "SELECT COUNT(*) FROM usrself_notifications_v2 WHERE TRIM(id) = ''",
        &Default::default(),
    )?;
    assert_eq!(blank[0][0], json!(0));
    Ok(())
}

#[test]
fn notification_mutations_update_only_the_requested_rows() -> Result<(), Error> {
    let (_dir, db) = test_db("mutations")?;
    for id in ["first", "second", "third"] {
        notification_add_v2(
            &db,
            "usr_self".into(),
            json!({
                "id": id,
                "createdAt": "2026-05-15T00:01:00Z",
                "seen": false
            }),
        )?;
    }
    notification_add_v1(
        &db,
        "usr_self".into(),
        json!({
            "id": "legacy",
            "created_at": "2026-05-15T00:00:00Z",
            "type": "invite",
            "$isExpired": true
        }),
    )?;

    notification_v2_mark_seen(&db, "usr_self".into(), " first ".into())?;
    notification_mark_read_bulk(
        &db,
        "usr_self".into(),
        [" second ", "", "missing"]
            .into_iter()
            .map(|id| NotificationRead {
                id: id.into(),
                version: 2,
                expire: false,
            })
            .collect(),
    )?;
    let before = Utc::now();
    notification_v2_expire(&db, "usr_self".into(), " third ".into())?;
    let after = Utc::now();
    notification_update_expired(&db, "usr_self".into(), " legacy ".into(), false)?;

    let v2 = db.execute(
        "SELECT id, expires_at, seen FROM usrself_notifications_v2 ORDER BY id",
        &Default::default(),
    )?;
    assert_eq!(v2[0], vec![json!("first"), Value::Null, json!(1)]);
    assert_eq!(v2[1], vec![json!("second"), Value::Null, json!(1)]);
    assert_eq!(v2[2][0], json!("third"));
    assert_eq!(v2[2][2], json!(1));
    let expires_at = DateTime::parse_from_rfc3339(v2[2][1].as_str().unwrap())
        .unwrap()
        .with_timezone(&Utc);
    assert!(expires_at.timestamp_millis() >= before.timestamp_millis());
    assert!(expires_at.timestamp_millis() <= after.timestamp_millis());

    let legacy = rows_by_id(
        &db,
        "SELECT expired FROM usrself_notifications WHERE id = @id",
        "legacy",
    )?;
    assert_eq!(legacy[0][0], json!(0));
    Ok(())
}

#[test]
fn expiring_a_v1_notification_marks_it_seen() -> Result<(), Error> {
    let (_dir, db) = test_db("notification-v1-expired-seen")?;
    for id in ["flagged", "expired"] {
        notification_add_v1(
            &db,
            "usr_self".into(),
            json!({
                "id": id,
                "created_at": "2026-05-15T00:00:00Z",
                "type": "friendRequest"
            }),
        )?;
    }

    notification_update_expired(&db, "usr_self".into(), "flagged".into(), true)?;
    notification_expire(&db, "usr_self".into(), "expired".into())?;

    for id in ["flagged", "expired"] {
        let row = rows_by_id(
            &db,
            "SELECT expired, seen FROM usrself_notifications WHERE id = @id",
            id,
        )?;
        assert_eq!(row, vec![vec![json!(1), json!(1)]], "{id}");
    }
    Ok(())
}

#[test]
fn mark_read_bulk_marks_seen_without_expiring_per_version() -> Result<(), Error> {
    let (_dir, db) = test_db("mark-read-bulk")?;
    for (id, notification_type) in [("legacy", "friendRequest"), ("invite", "invite")] {
        notification_add_v1(
            &db,
            "usr_self".into(),
            json!({
                "id": id,
                "created_at": "2026-05-15T00:00:00Z",
                "type": notification_type
            }),
        )?;
    }
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id": "modern",
            "createdAt": "2026-05-15T00:01:00Z",
            "seen": false
        }),
    )?;

    notification_mark_read_bulk(
        &db,
        "usr_self".into(),
        vec![
            NotificationRead {
                id: "legacy".into(),
                version: 1,
                expire: false,
            },
            NotificationRead {
                id: "invite".into(),
                version: 1,
                expire: true,
            },
            NotificationRead {
                id: "modern".into(),
                version: 2,
                expire: false,
            },
        ],
    )?;

    let legacy = rows_by_id(
        &db,
        "SELECT expired, seen FROM usrself_notifications WHERE id = @id",
        "legacy",
    )?;
    let invite = rows_by_id(
        &db,
        "SELECT expired, seen FROM usrself_notifications WHERE id = @id",
        "invite",
    )?;
    let modern = rows_by_id(
        &db,
        "SELECT seen, expires_at FROM usrself_notifications_v2 WHERE id = @id",
        "modern",
    )?;
    assert_eq!(legacy[0], vec![json!(0), json!(1)]);
    assert_eq!(invite[0], vec![json!(1), json!(1)]);
    assert_eq!(modern[0], vec![json!(1), Value::Null]);
    Ok(())
}

#[test]
fn combined_expire_and_delete_cover_both_versions_without_crossing_accounts() -> Result<(), Error> {
    let (_dir, db) = test_db("combined-actions")?;
    add_version_pair(&db, "usr_self", "shared")?;
    add_version_pair(&db, "usr_other", "shared")?;

    let before = Utc::now();
    notification_expire(&db, "usr_self".into(), " shared ".into())?;
    let after = Utc::now();

    let own_v1 = rows_by_id(
        &db,
        "SELECT expired FROM usrself_notifications WHERE id = @id",
        "shared",
    )?;
    let own_v2 = rows_by_id(
        &db,
        "SELECT expires_at, seen FROM usrself_notifications_v2 WHERE id = @id",
        "shared",
    )?;
    assert_eq!(own_v1[0][0], json!(1));
    assert_eq!(own_v2[0][1], json!(1));
    let expires_at = DateTime::parse_from_rfc3339(own_v2[0][0].as_str().unwrap())
        .unwrap()
        .with_timezone(&Utc);
    assert!(expires_at.timestamp_millis() >= before.timestamp_millis());
    assert!(expires_at.timestamp_millis() <= after.timestamp_millis());

    let other_v1 = rows_by_id(
        &db,
        "SELECT expired FROM usrother_notifications WHERE id = @id",
        "shared",
    )?;
    let other_v2 = rows_by_id(
        &db,
        "SELECT expires_at, seen FROM usrother_notifications_v2 WHERE id = @id",
        "shared",
    )?;
    assert_eq!(other_v1[0][0], json!(0));
    assert_eq!(other_v2[0], vec![Value::Null, json!(0)]);

    notification_delete(&db, "usr_self".into(), " shared ".into())?;
    let own_count = db.execute(
        concat!(
            "SELECT (SELECT COUNT(*) FROM usrself_notifications WHERE id = 'shared') + ",
            "(SELECT COUNT(*) FROM usrself_notifications_v2 WHERE id = 'shared')"
        ),
        &Default::default(),
    )?;
    let other_count = db.execute(
        concat!(
            "SELECT (SELECT COUNT(*) FROM usrother_notifications WHERE id = 'shared') + ",
            "(SELECT COUNT(*) FROM usrother_notifications_v2 WHERE id = 'shared')"
        ),
        &Default::default(),
    )?;
    assert_eq!(own_count[0][0], json!(0));
    assert_eq!(other_count[0][0], json!(2));
    Ok(())
}

#[test]
fn combined_expire_rolls_back_both_versions_when_the_second_write_fails() -> Result<(), Error> {
    let (_dir, db) = test_db("expire-atomic")?;
    add_version_pair(&db, "usr_self", "atomic")?;
    db.execute_non_query(
        concat!(
            "CREATE TRIGGER usrself_notification_expire_abort ",
            "BEFORE UPDATE ON usrself_notifications_v2 ",
            "WHEN NEW.id = 'atomic' BEGIN SELECT RAISE(ABORT, 'stop'); END"
        ),
        &Default::default(),
    )?;

    let error = notification_expire(&db, "usr_self".into(), "atomic".into()).unwrap_err();
    assert!(matches!(error, Error::Sqlite { .. }));
    let v1 = rows_by_id(
        &db,
        "SELECT expired FROM usrself_notifications WHERE id = @id",
        "atomic",
    )?;
    let v2 = rows_by_id(
        &db,
        "SELECT expires_at, seen FROM usrself_notifications_v2 WHERE id = @id",
        "atomic",
    )?;
    assert_eq!(v1[0][0], json!(0));
    assert_eq!(v2[0], vec![Value::Null, json!(0)]);
    Ok(())
}

#[test]
fn notification_v2_upsert_does_not_make_seen_rows_unseen() -> Result<(), Error> {
    let (_dir, db) = test_db("notification-v2-seen-monotonic")?;
    let notification = |seen| {
        json!({
            "id": "notif_seen",
            "createdAt": "2026-07-22T00:00:00Z",
            "type": "inviteResponse",
            "seen": seen
        })
    };

    notification_add_v2(&db, "usr_self".into(), notification(true))?;
    notification_add_v2(&db, "usr_self".into(), notification(false))?;

    let rows = rows_by_id(
        &db,
        "SELECT seen FROM usrself_notifications_v2 WHERE id = @id",
        "notif_seen",
    )?;
    assert_eq!(rows[0][0], json!(1));
    Ok(())
}

#[test]
fn vrcc_details_merge_preserves_poll_url_but_accepts_later_updates() -> Result<(), Error> {
    let (_dir, db) = test_db("vrcc-details-merge")?;
    let row = |id: &str, kind: &str, details: Value| {
        json!({
            "id": id, "createdAt": "2026-07-22T00:00:00Z", "type": kind,
            "source": if kind == "vrcc.notice" { "vrcc" } else { "vrchat" }, "details": details
        })
    };
    for transactional in [false, true] {
        let id = if transactional { "vrcc_43" } else { "vrcc_42" };
        let write = |details: Value| -> Result<(), Error> {
            let value = row(id, "vrcc.notice", details);
            if transactional {
                db.write_transaction(|tx| upsert_notification_v2(tx, "usrself", &value).map(|_| ()))
            } else {
                notification_add_v2(&db, "usr_self".into(), value)
            }
        };
        // 创建表后再覆盖两个实际写入入口。
        notification_add_v2(&db, "usr_self".into(), row(id, "vrcc.notice", json!({})))?;
        write(json!({"vrcc":{"url":"https://vrcc.cc/match/first","title":"original"}}))?;
        write(json!({}))?;
        let details = || -> Result<Value, Error> {
            let rows = rows_by_id(
                &db,
                "SELECT details FROM usrself_notifications_v2 WHERE id = @id",
                id,
            )?;
            Ok(serde_json::from_str(rows[0][0].as_str().unwrap()).unwrap())
        };
        assert_eq!(details()?["vrcc"]["url"], "https://vrcc.cc/match/first");
        write(json!({"vrcc":{"url":"https://vrcc.cc/match/second"}}))?;
        assert_eq!(details()?["vrcc"]["url"], "https://vrcc.cc/match/second");
        assert_eq!(details()?["vrcc"]["title"], "original");
    }
    for (id, kind) in [("not_ordinary", "invite"), ("vrcc_ordinary", "invite")] {
        notification_add_v2(&db, "usr_self".into(), row(id, kind, json!({"old":true})))?;
        notification_add_v2(&db, "usr_self".into(), row(id, kind, json!({})))?;
        assert_eq!(
            rows_by_id(
                &db,
                "SELECT details FROM usrself_notifications_v2 WHERE id = @id",
                id
            )?[0][0],
            "{}"
        );
    }
    notification_add_v2(
        &db,
        "usr_self".into(),
        row("vrcc_n_42", "vrcc.notice", json!({"vrcc":{"post":1}})),
    )?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        row(
            "vrcc_n_42",
            "vrcc.notice",
            json!({"vrcc":{"post":null,"world":"wrld_new"}}),
        ),
    )?;
    let rows = rows_by_id(
        &db,
        "SELECT details FROM usrself_notifications_v2 WHERE id = @id",
        "vrcc_n_42",
    )?;
    let details: Value = serde_json::from_str(rows[0][0].as_str().unwrap()).unwrap();
    assert_eq!(details["vrcc"]["world"], "wrld_new");
    assert!(details["vrcc"].get("post").is_none());
    Ok(())
}

#[test]
fn notification_add_v2_details_sql_guards_merge_by_incoming_identity_and_json_shape(
) -> Result<(), Error> {
    let (_dir, db) = test_db("v2-details-sql-guards")?;
    for (id, old_type, new_type, stored, incoming, expected) in [
        (
            "vrcc_object",
            "vrcc.notice",
            "vrcc.notice",
            r#"{"keep":1,"drop":2,"nested":{"old":3}}"#,
            json!({"drop":null,"nested":{"new":4}}),
            json!({"keep":1,"nested":{"old":3,"new":4}}),
        ),
        (
            "vrcc_type_change",
            "vrcc.notice",
            "invite",
            r#"{"keep":1}"#,
            json!({"new":2}),
            json!({"new":2}),
        ),
        (
            "ordinary_id",
            "vrcc.notice",
            "vrcc.notice",
            r#"{"keep":1}"#,
            json!({"new":2}),
            json!({"new":2}),
        ),
        (
            "vrcc_invalid",
            "vrcc.notice",
            "vrcc.notice",
            "not json",
            json!({"new":2}),
            json!({"new":2}),
        ),
        (
            "vrcc_array_old",
            "vrcc.notice",
            "vrcc.notice",
            "[1,2]",
            json!({"new":2}),
            json!({"new":2}),
        ),
        (
            "vrcc_array_new",
            "vrcc.notice",
            "vrcc.notice",
            r#"{"keep":1}"#,
            json!([3, 4]),
            json!([3, 4]),
        ),
        (
            "vrcc_scalar_new",
            "vrcc.notice",
            "vrcc.notice",
            r#"{"keep":1}"#,
            json!("text"),
            json!("text"),
        ),
        (
            "vrcc_null_old",
            "vrcc.notice",
            "vrcc.notice",
            "null",
            json!({"new":2}),
            json!({"new":2}),
        ),
    ] {
        notification_add_v2(
            &db,
            "usr_self".into(),
            json!({"id":id, "type":old_type, "source":"vrcc", "details":{}}),
        )?;
        // 直接模拟旧数据库中保存的非对象/损坏 JSON，验证 json_valid 短路保护。
        db.execute_non_query(
            "UPDATE usrself_notifications_v2 SET details = @details WHERE id = @id",
            &ParamsBuilder::new()
                .set("id", id)
                .set("details", stored)
                .build(),
        )?;
        notification_add_v2(
            &db,
            "usr_self".into(),
            json!({"id":id, "type":new_type, "source":"vrcc", "details":incoming}),
        )?;
        let rows = rows_by_id(
            &db,
            "SELECT details FROM usrself_notifications_v2 WHERE id = @id",
            id,
        )?;
        assert_eq!(
            serde_json::from_str::<Value>(rows[0][0].as_str().unwrap())?,
            expected,
            "{id}"
        );
    }
    Ok(())
}

#[test]
fn notification_add_v2_conflict_updates_every_non_key_column_and_preserves_row_identity(
) -> Result<(), Error> {
    let (_dir, db) = test_db("v2-conflict-all-columns")?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id":"vrcc_all", "createdAt":"2026-04-04T00:00:00Z",
            "updatedAt":"old", "expiresAt":"old", "type":"vrcc.notice",
            "source":"vrcc", "eventKind":"link",
            "link":"old", "linkText":"old", "message":"old", "title":"old",
            "imageUrl":"old", "seen":true, "senderUserId":"old", "senderUsername":"old",
            "data":{"old":1}, "responses":["old"], "details":{"keep":1,"change":"old"}
        }),
    )?;
    let rowid = rows_by_id(
        &db,
        "SELECT rowid FROM usrself_notifications_v2 WHERE id = @id",
        "vrcc_all",
    )?[0][0]
        .clone();
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id":"vrcc_all", "createdAt":"2026-04-04T00:00:00.9999Z",
            "updatedAt":"new-updated", "expiresAt":"new-expires", "type":"vrcc.notice",
            "source":"vrcc", "eventKind":"gift",
            "link":"new-link", "linkText":"new-link-text", "message":"new-message", "title":"new-title",
            "imageUrl":"new-image", "seen":false, "senderUserId":"new-sender", "senderUsername":"new-name",
            "data":{"new":2}, "responses":["new"], "details":{"change":"new"}
        }),
    )?;
    let rows = rows_by_id(
        &db,
        concat!(
            "SELECT rowid, id, created_at, updated_at, expires_at, type, link, link_text, ",
            "message, title, image_url, seen, sender_user_id, sender_username, data, responses, ",
            "details, created_at_ms, source, event_kind FROM usrself_notifications_v2 WHERE id = @id"
        ),
        "vrcc_all",
    )?;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0][..14],
        [
            rowid,
            json!("vrcc_all"),
            json!("2026-04-04T00:00:00.9999Z"),
            json!("new-updated"),
            json!("new-expires"),
            json!("vrcc.notice"),
            json!("new-link"),
            json!("new-link-text"),
            json!("new-message"),
            json!("new-title"),
            json!("new-image"),
            json!(1),
            json!("new-sender"),
            json!("new-name"),
        ]
    );
    for (column, expected) in [
        (14, json!({"new":2})),
        (15, json!(["new"])),
        (16, json!({"keep":1,"change":"new"})),
    ] {
        assert_eq!(
            serde_json::from_str::<Value>(rows[0][column].as_str().unwrap())?,
            expected
        );
    }
    assert_eq!(rows[0][17], json!(1_775_260_800_999_i64));
    assert_eq!(rows[0][18], json!("vrcc"));
    assert_eq!(rows[0][19], json!("gift"));
    Ok(())
}

#[test]
fn read_cursor_excludes_notes_and_invalid_suffixes() -> Result<(), Error> {
    let (_dir, db) = test_db("read-cursor-id-spaces")?;
    for id in [
        "vrcc_42",
        "vrcc_43",
        "vrcc_n_42",
        "vrcc_",
        "vrcc_42bad",
        "other_42",
        "other_43",
    ] {
        add_unseen_v2(&db, id, "vrcc.notice")?;
    }
    notification_mark_seen_up_to(&db, "usr_self".into(), "vrcc_", 42)?;
    assert_eq!(seen_flag(&db, "vrcc_42")?, 1);
    for id in ["vrcc_43", "vrcc_n_42", "vrcc_", "vrcc_42bad", "other_42"] {
        assert_eq!(seen_flag(&db, id)?, 0, "{id}");
    }
    notification_mark_seen_up_to(&db, "usr_self".into(), "other_", 42)?;
    assert_eq!(seen_flag(&db, "other_42")?, 1);
    assert_eq!(seen_flag(&db, "other_43")?, 0);
    Ok(())
}

/// 往 v2 表塞一行，只关心 id / type / seen。
fn add_unseen_v2(db: &DatabaseService, id: &str, kind: &str) -> Result<(), Error> {
    notification_add_v2(
        db,
        "usr_self".into(),
        json!({
            "id": id,
            "createdAt": "2026-07-22T00:00:00Z",
            "type": kind,
            "seen": false
        }),
    )
}

fn seen_flag(db: &DatabaseService, id: &str) -> Result<i64, Error> {
    let rows = rows_by_id(
        db,
        "SELECT seen FROM usrself_notifications_v2 WHERE id = @id",
        id,
    )?;
    Ok(rows
        .first()
        .map(|row| strict_row_i64(row, 0))
        .transpose()?
        .unwrap_or(-1))
}

#[test]
fn mark_seen_up_to_compares_the_number_not_the_text() -> Result<(), Error> {
    let (_dir, db) = test_db("mark-seen-up-to-numeric")?;
    for id in ["vrcc_9", "vrcc_10", "other_10"] {
        add_unseen_v2(&db, id, "vrcc.notice")?;
    }

    notification_mark_seen_up_to(&db, "usr_self".into(), "vrcc_", 9)?;

    // 字符串序里 "vrcc_9" 大于 "vrcc_10"；按数字比才只有 9 该被标已读。
    assert_eq!(seen_flag(&db, "vrcc_9")?, 1);
    assert_eq!(seen_flag(&db, "vrcc_10")?, 0);
    // 前缀不匹配的行不受影响。
    assert_eq!(seen_flag(&db, "other_10")?, 0);
    Ok(())
}

#[test]
fn mark_seen_up_to_covers_every_row_at_or_below_the_cursor() -> Result<(), Error> {
    let (_dir, db) = test_db("mark-seen-up-to-range")?;
    for id in ["vrcc_1", "vrcc_2", "vrcc_3"] {
        add_unseen_v2(&db, id, "vrcc.notice")?;
    }

    notification_mark_seen_up_to(&db, "usr_self".into(), "vrcc_", 2)?;

    assert_eq!(seen_flag(&db, "vrcc_1")?, 1);
    assert_eq!(seen_flag(&db, "vrcc_2")?, 1);
    assert_eq!(seen_flag(&db, "vrcc_3")?, 0);
    Ok(())
}

#[test]
fn mark_seen_up_to_never_reverts_a_read_row() -> Result<(), Error> {
    let (_dir, db) = test_db("mark-seen-up-to-monotonic")?;
    // 游标退回去（换设备、服务端回退）也不该把已读变回未读。
    add_unseen_v2(&db, "vrcc_5", "vrcc.notice")?;
    notification_mark_seen_up_to(&db, "usr_self".into(), "vrcc_", 5)?;

    notification_mark_seen_up_to(&db, "usr_self".into(), "vrcc_", 1)?;

    assert_eq!(seen_flag(&db, "vrcc_5")?, 1);
    Ok(())
}

#[test]
fn mark_seen_up_to_treats_a_blank_prefix_as_no_match() -> Result<(), Error> {
    let (_dir, db) = test_db("mark-seen-up-to-blank")?;
    add_unseen_v2(&db, "vrcc_1", "vrcc.notice")?;

    // 空前缀会让每一条都「不超过」游标，所以必须当作不做任何事。
    notification_mark_seen_up_to(&db, "usr_self".into(), "   ", 99)?;

    assert_eq!(seen_flag(&db, "vrcc_1")?, 0);
    Ok(())
}

/// `type` 是来源的唯一判据：聚合方只给类型、没重复声明 `source` 时，
/// 星遇行不能被当成 VRChat 通知写进去。
#[test]
fn an_external_row_is_classified_by_type_without_an_explicit_source() -> Result<(), Error> {
    let (_dir, db) = test_db("v2-source-from-type")?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id":"vrcc_7", "createdAt":"2026-07-22T00:00:00Z",
            "type":"vrcc.notice", "eventKind":"chat"
        }),
    )?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({"id":"vr_1", "createdAt":"2026-07-22T00:00:00Z", "type":"invite"}),
    )?;

    let external = rows_by_id(
        &db,
        "SELECT source, event_kind FROM usrself_notifications_v2 WHERE id = @id",
        "vrcc_7",
    )?;
    assert_eq!(external[0][0], json!("vrcc"));
    assert_eq!(external[0][1], json!("chat"));

    let vrchat = rows_by_id(
        &db,
        "SELECT source, event_kind FROM usrself_notifications_v2 WHERE id = @id",
        "vr_1",
    )?;
    assert_eq!(vrchat[0][0], json!("vrchat"));
    assert_eq!(vrchat[0][1], json!(""));
    Ok(())
}

/// 筛选按事件种类精确匹配，带首尾空白的值会落进「其他」，所以落库前归一。
/// 后续一次只知道类型、没带事件种类的写入，保留库里已有的种类。
#[test]
fn an_event_kind_is_normalized_and_survives_a_later_write_without_one() -> Result<(), Error> {
    let (_dir, db) = test_db("v2-kind-normalized")?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({
            "id":"vrcc_8", "createdAt":"2026-07-22T00:00:00Z",
            "type":"vrcc.notice", "eventKind":"  cross  "
        }),
    )?;
    notification_add_v2(
        &db,
        "usr_self".into(),
        json!({"id":"vrcc_8", "createdAt":"2026-07-22T00:00:01Z", "type":"vrcc.notice"}),
    )?;

    let rows = rows_by_id(
        &db,
        "SELECT source, event_kind FROM usrself_notifications_v2 WHERE id = @id",
        "vrcc_8",
    )?;
    assert_eq!(rows[0][0], json!("vrcc"));
    assert_eq!(rows[0][1], json!("cross"));
    Ok(())
}
