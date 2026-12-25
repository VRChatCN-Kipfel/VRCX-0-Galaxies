use crate::database::{
    schema::{add_column_if_missing, notification_source_indexes, NOTIFICATION_SOURCE_COLUMNS},
    DatabaseService,
};
use crate::Error;

pub fn ensure_realtime_tables(db: &DatabaseService, user_prefix: &str) -> Result<(), Error> {
    ensure_user_prefix(user_prefix)?;
    db.ensure_schema_once(&format!("realtime:{user_prefix}"), || {
        for sql in realtime_table_statements(user_prefix) {
            db.execute_non_query(&sql, &Default::default())?;
        }
        let notification_v1_table = format!("{user_prefix}_notifications");
        if add_column_if_missing(
            db,
            &notification_v1_table,
            "seen",
            "INTEGER NOT NULL DEFAULT 0",
        )? {
            db.execute_non_query(
                &format!("UPDATE {notification_v1_table} SET seen = 1 WHERE expired = 1"),
                &Default::default(),
            )?;
        }
        add_column_if_missing(db, &notification_v1_table, "location", "TEXT")?;
        // Existing rows are backfilled by the versioned migration, never scanned at startup.
        for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
            let table = format!("{user_prefix}_{suffix}");
            add_column_if_missing(db, &table, "created_at_ms", "INTEGER NOT NULL DEFAULT 0")?;
            for (column, definition) in NOTIFICATION_SOURCE_COLUMNS {
                add_column_if_missing(db, &table, column, definition)?;
            }
            let v2 = suffix == "notifications_v2";
            for sql in notification_time_index_statements(&table, v2)
                .into_iter()
                .chain(notification_source_indexes(&table, v2))
            {
                db.execute_non_query(&sql, &Default::default())?;
            }
            if suffix != "app_notification_log" {
                // Invite history still filters the original TEXT timestamp. Reuse the
                // legacy name so upgraded databases do not get a duplicate index.
                db.execute_non_query(
                    &format!("CREATE INDEX IF NOT EXISTS {table}_created_id_idx ON {table} (created_at DESC, id DESC)"),
                    &Default::default(),
                )?;
            }
        }
        Ok(())
    })
}

pub fn normalize_user_table_prefix(user_id: &str) -> Result<String, Error> {
    let normalized = user_id.trim().to_string();
    if normalized.is_empty() {
        return Err(Error::Database(
            "User table prefix requires a user id.".into(),
        ));
    }
    let mut user_prefix = normalized.replace(['-', '_'], "");
    if !user_prefix.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return Err(Error::Database(
            "User table prefix contains invalid characters.".into(),
        ));
    }
    if user_prefix
        .chars()
        .next()
        .map(|ch| ch.is_ascii_digit())
        .unwrap_or(false)
    {
        user_prefix = format!("_{user_prefix}");
    }
    ensure_user_prefix(&user_prefix)?;
    Ok(user_prefix)
}

fn ensure_user_prefix(user_prefix: &str) -> Result<(), Error> {
    let mut chars = user_prefix.chars();
    let Some(first) = chars.next() else {
        return Err(Error::Database("User table prefix is required.".into()));
    };
    if !(first.is_ascii_alphabetic() || first == '_') || !chars.all(|ch| ch.is_ascii_alphanumeric())
    {
        return Err(Error::Database(
            "User table prefix contains invalid characters.".into(),
        ));
    }
    Ok(())
}

fn realtime_table_statements(user_prefix: &str) -> Vec<String> {
    let [(_, source), (_, event_kind)] = NOTIFICATION_SOURCE_COLUMNS;
    vec![
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_feed_gps (id INTEGER PRIMARY KEY, created_at TEXT, user_id TEXT, display_name TEXT, location TEXT, world_name TEXT, previous_location TEXT, time INTEGER, group_name TEXT)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_gps_user_created_idx ON {user_prefix}_feed_gps (user_id, created_at)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_gps_location_idx ON {user_prefix}_feed_gps (location)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_gps_created_id_idx ON {user_prefix}_feed_gps (created_at DESC, id DESC)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_feed_status (id INTEGER PRIMARY KEY, created_at TEXT, user_id TEXT, display_name TEXT, status TEXT, status_description TEXT, previous_status TEXT, previous_status_description TEXT)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_status_user_created_idx ON {user_prefix}_feed_status (user_id, created_at)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_status_created_id_idx ON {user_prefix}_feed_status (created_at DESC, id DESC)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_feed_bio (id INTEGER PRIMARY KEY, created_at TEXT, user_id TEXT, display_name TEXT, bio TEXT, previous_bio TEXT)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_bio_user_created_idx ON {user_prefix}_feed_bio (user_id, created_at)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_bio_created_id_idx ON {user_prefix}_feed_bio (created_at DESC, id DESC)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_feed_avatar (id INTEGER PRIMARY KEY, created_at TEXT, user_id TEXT, display_name TEXT, owner_id TEXT, avatar_name TEXT, current_avatar_image_url TEXT, current_avatar_thumbnail_image_url TEXT, previous_current_avatar_image_url TEXT, previous_current_avatar_thumbnail_image_url TEXT)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_avatar_user_created_idx ON {user_prefix}_feed_avatar (user_id, created_at)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_avatar_created_id_idx ON {user_prefix}_feed_avatar (created_at DESC, id DESC)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_feed_online_offline (id INTEGER PRIMARY KEY, created_at TEXT, user_id TEXT, display_name TEXT, type TEXT, location TEXT, world_name TEXT, time INTEGER, group_name TEXT)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_online_offline_user_created_idx ON {user_prefix}_feed_online_offline (user_id, created_at)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_online_offline_created_id_idx ON {user_prefix}_feed_online_offline (created_at DESC, id DESC)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_feed_online_offline_online_location_idx ON {user_prefix}_feed_online_offline (location) WHERE type = 'Online'"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_self_profile_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT '', field TEXT NOT NULL DEFAULT '', value TEXT NOT NULL DEFAULT '', previous_value TEXT NOT NULL DEFAULT '')"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_self_profile_log_field_created_idx ON {user_prefix}_self_profile_log (field, created_at DESC, id DESC)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_friend_log_current (user_id TEXT PRIMARY KEY, display_name TEXT, trust_level TEXT, friend_number INTEGER)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_friend_log_history (id INTEGER PRIMARY KEY, created_at TEXT, type TEXT, user_id TEXT, display_name TEXT, previous_display_name TEXT, trust_level TEXT, previous_trust_level TEXT, friend_number INTEGER)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_friend_log_history_user_id_idx ON {user_prefix}_friend_log_history (user_id)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_friend_log_history_time_idx ON {user_prefix}_friend_log_history (COALESCE(julianday(created_at), 0) DESC, id DESC)"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_notifications (id TEXT PRIMARY KEY, created_at TEXT, created_at_ms INTEGER NOT NULL DEFAULT 0, type TEXT, sender_user_id TEXT, sender_username TEXT, receiver_user_id TEXT, message TEXT, world_id TEXT, world_name TEXT, image_url TEXT, invite_message TEXT, request_message TEXT, response_message TEXT, location TEXT, expired INTEGER, seen INTEGER NOT NULL DEFAULT 0, source {source}, event_kind {event_kind})"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_notifications_v2 (id TEXT PRIMARY KEY, created_at TEXT, created_at_ms INTEGER NOT NULL DEFAULT 0, updated_at TEXT, expires_at TEXT, type TEXT, link TEXT, link_text TEXT, message TEXT, title TEXT, image_url TEXT, seen INTEGER, sender_user_id TEXT, sender_username TEXT, data TEXT, responses TEXT, details TEXT, source {source}, event_kind {event_kind})"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_app_notification_log (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, created_at_ms INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL, subject_id TEXT NOT NULL DEFAULT '', subject_name TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '', message_key TEXT NOT NULL, message_params TEXT NOT NULL DEFAULT '{{}}', source {source}, event_kind {event_kind})"),
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_avatar_history (avatar_id TEXT PRIMARY KEY, created_at TEXT, time INTEGER)"),
        // Recorded since 2026-08-26; earlier visits only have the cumulative `_avatar_history.time`.
        format!("CREATE TABLE IF NOT EXISTS {user_prefix}_avatar_wear_log (id INTEGER PRIMARY KEY AUTOINCREMENT, avatar_id TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, time INTEGER NOT NULL)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_avatar_wear_log_ended_idx ON {user_prefix}_avatar_wear_log (ended_at)"),
        format!("CREATE INDEX IF NOT EXISTS {user_prefix}_avatar_wear_log_started_idx ON {user_prefix}_avatar_wear_log (started_at)"),
    ]
}

/// Shared by new-account schema creation, maintenance, and the versioned backfill.
pub(crate) fn notification_time_index_statements(table: &str, v2: bool) -> Vec<String> {
    let mut statements = vec![format!(
        "CREATE INDEX IF NOT EXISTS {table}_created_ms_id_idx ON {table} (created_at_ms DESC, id DESC)"
    )];
    if v2 {
        statements.extend([
            format!("CREATE INDEX IF NOT EXISTS {table}_seen_created_ms_id_idx ON {table} (seen, created_at_ms DESC, id DESC)"),
            format!("CREATE INDEX IF NOT EXISTS {table}_type_created_ms_id_idx ON {table} (type, created_at_ms DESC, id DESC)"),
        ]);
    }
    statements
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invite_text_indexes_cover_new_legacy_and_maintenance_tables() -> Result<(), Error> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-invite-text-index-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = DatabaseService::new(&directory.join("test.sqlite3"))?;
            // New account, legacy tables missing indexes, and an upgraded account
            // that already retains the old TEXT indexes all use the same names.
            for prefix in ["usrnew", "usrold", "usrretained", "usrmaintenance"] {
                if prefix != "usrnew" {
                    for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
                        let table = format!("{prefix}_{suffix}");
                        db.execute_non_query(
                            &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT, seen INTEGER, expired INTEGER, type TEXT, sender_user_id TEXT, sender_username TEXT, receiver_user_id TEXT)"),
                            &Default::default(),
                        )?;
                        if prefix == "usrretained" && suffix != "app_notification_log" {
                            db.execute_non_query(
                                &format!("CREATE INDEX {table}_created_id_idx ON {table} (created_at DESC, id DESC)"),
                                &Default::default(),
                            )?;
                        }
                    }
                }
                if prefix == "usrmaintenance" {
                    crate::database::schema::add_notification_indexes(&db)?;
                    crate::database::schema::add_notification_indexes(&db)?;
                } else {
                    ensure_realtime_tables(&db, prefix)?;
                    ensure_realtime_tables(&db, prefix)?;
                }
                for suffix in ["notifications", "notifications_v2"] {
                    let table = format!("{prefix}_{suffix}");
                    let indexes = db.execute(
                        &format!("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = '{table}' AND name = '{table}_created_id_idx'"),
                        &Default::default(),
                    )?;
                    assert_eq!(indexes.len(), 1);
                    let definition = db.execute(
                        &format!(
                            "SELECT sql FROM sqlite_schema WHERE name = '{table}_created_id_idx'"
                        ),
                        &Default::default(),
                    )?;
                    assert!(definition[0][0]
                        .as_str()
                        .unwrap()
                        .contains("(created_at DESC, id DESC)"));
                    db.execute_non_query(
                        &format!("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1000) INSERT INTO {table} (id, created_at, created_at_ms, type, sender_user_id, sender_username) SELECT printf('n%04d', n), strftime('%Y-%m-%dT%H:%M:%S.000Z', '2026-01-01', '+' || n || ' minutes'), 1767225600000 + n * 60000, CASE WHEN n % 10 = 0 THEN 'invite' ELSE 'friendRequest' END, 'usr_other', 'Other' FROM seq"),
                        &Default::default(),
                    )?;
                    let fields = if suffix == "notifications" {
                        "sender_user_id, sender_username, receiver_user_id, type, created_at"
                    } else {
                        "sender_user_id, sender_username, type, created_at"
                    };
                    let params = crate::common::ParamsBuilder::new()
                        .set("from", "2026-01-01T16:00:00.000Z")
                        .set("to", "2026-01-01T16:40:00.000Z")
                        .build();
                    let sql = format!("SELECT {fields} FROM {table} WHERE lower(type) LIKE '%invite%' AND created_at >= @from AND created_at <= @to");
                    let plan = db.execute(&format!("EXPLAIN QUERY PLAN {sql}"), &params)?;
                    assert!(
                        plan.iter().any(|row| row[3]
                            .as_str()
                            .is_some_and(|detail| detail.contains("SEARCH")
                                && detail.contains(&format!("{table}_created_id_idx")))),
                        "{plan:?}"
                    );
                    let indexed = db.execute(&sql, &params)?;
                    let scanned = db.execute(
                        &sql.replace(
                            &format!("FROM {table}"),
                            &format!("FROM {table} NOT INDEXED"),
                        ),
                        &params,
                    )?;
                    let sort_rows = |mut rows: Vec<Vec<serde_json::Value>>| {
                        rows.sort_by_key(|row| serde_json::to_string(row).unwrap());
                        rows
                    };
                    assert_eq!(indexed.len(), 5);
                    assert_eq!(sort_rows(indexed), sort_rows(scanned));
                    for (predicate, expected_index) in if suffix == "notifications_v2" {
                        vec![
                            ("", "created_ms_id_idx"),
                            ("seen = 0 AND ", "seen_created_ms_id_idx"),
                            ("type = 'invite' AND ", "type_created_ms_id_idx"),
                        ]
                    } else {
                        vec![("", "created_ms_id_idx")]
                    } {
                        let plan = db.execute(
                            &format!("EXPLAIN QUERY PLAN SELECT id FROM {table} WHERE {predicate}(created_at_ms, id) < (1767288000000, 'z') ORDER BY created_at_ms DESC, id DESC LIMIT 10"),
                            &Default::default(),
                        )?;
                        assert!(
                            plan.iter().any(|row| row[3].as_str().is_some_and(
                                |detail| detail.contains(&format!("{table}_{expected_index}"))
                            )),
                            "{plan:?}"
                        );
                        assert!(
                            !plan.iter().any(|row| row[3]
                                .as_str()
                                .is_some_and(|detail| detail.contains("TEMP B-TREE"))),
                            "{plan:?}"
                        );
                    }
                }
                assert!(db.execute(
                    &format!("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = '{prefix}_app_notification_log_created_id_idx'"),
                    &Default::default(),
                )?.is_empty());
            }
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }

    #[test]
    fn ensure_epoch_add_has_default_but_does_not_rebuild_nullable_columns() -> Result<(), Error> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-ensure-epoch-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = DatabaseService::new(&directory.join("test.sqlite3"))?;
            for (prefix, epoch_column, source_columns) in [
                ("usrold", "", ""),
                (
                    "usrnullable",
                    ", created_at_ms INTEGER",
                    ", SOURCE TEXT NOT NULL DEFAULT 'vrchat', EVENT_KIND TEXT NOT NULL DEFAULT ''",
                ),
            ] {
                for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
                    let table = format!("{prefix}_{suffix}");
                    db.execute_non_query(&format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT, seen INTEGER, expired INTEGER, type TEXT{epoch_column}{source_columns})"), &Default::default())?;
                    db.execute_non_query(&format!("INSERT INTO {table} (id, created_at) VALUES ('legacy', '2026-04-04T00:00:00Z')"), &Default::default())?;
                }
                ensure_realtime_tables(&db, prefix)?;
                for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
                    let table = format!("{prefix}_{suffix}");
                    let columns =
                        db.execute(&format!("PRAGMA table_info({table})"), &Default::default())?;
                    let epoch = columns
                        .iter()
                        .find(|row| row[1] == "created_at_ms")
                        .unwrap();
                    assert_eq!(epoch[2], "INTEGER");
                    let rows = db.execute(
                        &format!("SELECT created_at_ms, source, event_kind FROM {table}"),
                        &Default::default(),
                    )?;
                    assert_eq!(rows[0][1], "vrchat");
                    assert_eq!(rows[0][2], "");
                    for (column, default) in [("source", "'vrchat'"), ("event_kind", "''")] {
                        let metadata = columns
                            .iter()
                            .find(|row| row[1].as_str().unwrap().eq_ignore_ascii_case(column))
                            .unwrap();
                        assert_eq!(metadata[2], "TEXT");
                        assert_eq!(metadata[3], 1);
                        assert_eq!(metadata[4], default);
                    }
                    if epoch_column.is_empty() {
                        assert_eq!(epoch[3], 1);
                        assert_eq!(epoch[4], "0");
                        // Ensure adds a sentinel, not a timestamp backfill at startup.
                        assert_eq!(rows[0][0], 0);
                        db.execute_non_query(
                            &format!("INSERT INTO {table} (id) VALUES ('default')"),
                            &Default::default(),
                        )?;
                        assert_eq!(db.execute(&format!("SELECT created_at_ms, typeof(created_at_ms) FROM {table} WHERE id = 'default'"), &Default::default())?[0], vec![serde_json::json!(0), serde_json::json!("integer")]);
                        assert!(db
                            .execute_non_query(
                                &format!(
                                    "INSERT INTO {table} (id, created_at_ms) VALUES ('null', NULL)"
                                ),
                                &Default::default()
                            )
                            .is_err());
                    } else {
                        assert_eq!(epoch[3], 0);
                        assert!(epoch[4].is_null());
                        assert!(rows[0][0].is_null());
                    }
                }
            }
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }
}
