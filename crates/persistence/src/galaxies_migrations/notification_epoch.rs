use crate::migration::{Migration, MigrationTx, Step};
use crate::notifications::notification_epoch_ms;
use crate::{Error, Result};

const BATCH_SIZE: usize = 500;

const SUFFIXES: [&str; 3] = ["notifications", "notifications_v2", "app_notification_log"];

pub(super) fn migration() -> Migration {
    Migration::new(1, "notification epoch millisecond keys")
        .step(Step::custom(|tx, _| {
            for (table, v2) in notification_tables(tx)? {
                let columns = tx.query(&format!("PRAGMA table_info({table})"))?;
                if !columns
                    .iter()
                    .any(|row| row.get(1).and_then(|value| value.as_str()) == Some("created_at_ms"))
                {
                    tx.execute_non_query(&format!(
                        "ALTER TABLE {table} ADD COLUMN created_at_ms INTEGER NOT NULL DEFAULT 0"
                    ))?;
                }
                visit_notification_rows(tx, &table, "created_at", |rowid, row| {
                    let ms = notification_epoch_ms(
                        row.get(1).and_then(|value| value.as_str()).unwrap_or(""),
                    );
                    // rowid is an integer selected from SQLite, never external text.
                    tx.execute_non_query(&format!(
                        "UPDATE {table} SET created_at_ms = {ms} WHERE rowid = {rowid}"
                    ))?;
                    Ok(())
                })?;
                for sql in crate::realtime::notification_time_index_statements(&table, v2) {
                    tx.execute_non_query(&sql)?;
                }
            }
            Ok(())
        }))
        .verify(|tx, _| {
            for (table, _) in notification_tables(tx)? {
                visit_notification_rows(
                    tx,
                    &table,
                    "created_at, created_at_ms, typeof(created_at_ms)",
                    |_, row| {
                        let expected = notification_epoch_ms(
                            row.get(1).and_then(|value| value.as_str()).unwrap_or(""),
                        );
                        if row.get(2).and_then(|value| value.as_i64()) != Some(expected)
                            || row.get(3).and_then(|value| value.as_str()) != Some("integer")
                        {
                            return Err(Error::InvalidData(format!(
                                "Notification epoch verification failed for {table}"
                            )));
                        }
                        Ok(())
                    },
                )?;
            }
            Ok(())
        })
}

/// Bound retained row data for both backfill and verification. The first page has
/// no lower bound: SQLite permits zero and negative rowids in legacy tables.
fn visit_notification_rows(
    tx: &dyn MigrationTx,
    table: &str,
    columns: &str,
    mut visit: impl FnMut(i64, &[serde_json::Value]) -> Result<()>,
) -> Result<()> {
    let mut last_rowid = None;
    loop {
        let after = last_rowid
            .map(|id| format!(" WHERE rowid > {id}"))
            .unwrap_or_default();
        let rows = tx.query(&format!(
            "SELECT rowid, {columns} FROM {table}{after} ORDER BY rowid LIMIT {BATCH_SIZE}"
        ))?;
        if rows.is_empty() {
            break;
        }
        let count = rows.len();
        for row in rows {
            let rowid = row
                .first()
                .and_then(|value| value.as_i64())
                .ok_or_else(|| {
                    Error::InvalidData("Notification migration requires integer rowid".into())
                })?;
            visit(rowid, &row)?;
            last_rowid = Some(rowid);
        }
        if count < BATCH_SIZE {
            break;
        }
    }
    Ok(())
}

fn notification_tables(tx: &dyn MigrationTx) -> Result<Vec<(String, bool)>> {
    let mut tables = Vec::new();
    for row in tx.query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")? {
        let Some(table) = row.first().and_then(|value| value.as_str()) else {
            continue;
        };
        for suffix in SUFFIXES {
            let Some(prefix) = table.strip_suffix(&format!("_{suffix}")) else {
                continue;
            };
            let mut chars = prefix.chars();
            // Match ensure_realtime_tables' identifier contract, including non-usr owners.
            if chars
                .next()
                .is_some_and(|ch| ch.is_ascii_alphabetic() || ch == '_')
                && chars.all(|ch| ch.is_ascii_alphanumeric())
            {
                tables.push((table.to_owned(), suffix == "notifications_v2"));
            }
        }
    }
    Ok(tables)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::migration::NoopProgress;

    fn run(
        db: &crate::DatabaseService,
        migrations: &[Migration],
        sink: &dyn crate::migration::ProgressSink,
    ) -> Result<crate::migration::Report> {
        crate::migration::run_with_store(
            db,
            migrations,
            sink,
            crate::migration::VersionStore::Config(crate::galaxies_migrations::DATA_VERSION_KEY),
        )
    }

    #[test]
    fn bounded_backfill_and_verify_cover_multiple_pages_and_nonpositive_rowids() -> Result<()> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-notification-chunks-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = crate::DatabaseService::new(&directory.join("test.sqlite3"))?;
            db.execute_non_query(
                "CREATE TABLE usrbig_notifications (id TEXT PRIMARY KEY, created_at TEXT)",
                &Default::default(),
            )?;
            let table = "usrbig_notifications";
            db.write_transaction(|tx| {
                for rowid in -2..=1100_i64 {
                    tx.execute_non_query(&format!("INSERT INTO {table} (rowid,id,created_at) VALUES ({rowid}, 'n{rowid}', '2026-04-04T08:00:00.1239+08:00')"), &Default::default())?;
                }
                tx.execute_non_query(&format!("INSERT INTO {table} (rowid,id,created_at) VALUES ({}, 'max', 'not-a-date')", i64::MAX), &Default::default())?;
                Ok(())
            })?;
            run(&db, &[migration()], &NoopProgress)?;
            assert_eq!(
                db.execute(
                    "SELECT COUNT(*) FROM usrbig_notifications WHERE created_at_ms = 1775260800123",
                    &Default::default()
                )?[0][0],
                1103
            );
            assert_eq!(
                db.execute(
                    "SELECT created_at_ms FROM usrbig_notifications WHERE id = 'max'",
                    &Default::default()
                )?[0][0],
                0
            );
            assert_eq!(db.execute("SELECT COUNT(*) FROM usrbig_notifications WHERE rowid <= 0 AND created_at_ms = 1775260800123", &Default::default())?[0][0], 3);
            db.write_transaction(|tx| {
                let mut visited = Vec::new();
                visit_notification_rows(tx, table, "created_at", |rowid, _| {
                    visited.push(rowid);
                    Ok(())
                })?;
                assert_eq!(visited.len(), 1104);
                assert_eq!(&visited[..3], &[-2, -1, 0]);
                assert_eq!(*visited.last().unwrap(), i64::MAX);
                Ok(())
            })?;
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }

    #[test]
    fn failed_backfill_rolls_back_columns_rows_and_version() -> Result<()> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-notification-rollback-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = crate::DatabaseService::new(&directory.join("test.sqlite3"))?;
            for table in ["usra_notifications", "usrz_notifications"] {
                db.execute_non_query(
                    &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT)"),
                    &Default::default(),
                )?;
                db.execute_non_query(
                    &format!("INSERT INTO {table} VALUES ('legacy', '2026-04-04T00:00:00.1239Z')"),
                    &Default::default(),
                )?;
            }
            db.write_transaction(|tx| {
                for rowid in 2..=601_i64 {
                    tx.execute_non_query(&format!("INSERT INTO usrz_notifications (rowid,id,created_at) VALUES ({rowid}, 'n{rowid}', '2026-04-04T00:00:00.1239Z')"), &Default::default())?;
                }
                Ok(())
            })?;
            db.execute_non_query("CREATE TRIGGER fail_epoch_update BEFORE UPDATE ON usrz_notifications WHEN NEW.rowid = 501 BEGIN SELECT RAISE(ABORT, 'injected failure after first batch'); END", &Default::default())?;
            assert!(run(&db, &[migration()], &NoopProgress).is_err());
            assert_eq!(crate::galaxies_migrations::data_version(&db)?, 0);
            for table in ["usra_notifications", "usrz_notifications"] {
                let columns =
                    db.execute(&format!("PRAGMA table_info({table})"), &Default::default())?;
                assert!(!columns.iter().any(
                    |row| row.get(1).and_then(|value| value.as_str()) == Some("created_at_ms")
                ));
                assert_eq!(
                    db.execute(
                        &format!("SELECT created_at FROM {table}"),
                        &Default::default()
                    )?[0][0],
                    "2026-04-04T00:00:00.1239Z"
                );
            }
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }

    #[test]
    fn nullable_experiment_is_backfilled_without_rebuilding_its_constraint() -> Result<()> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-notification-nullable-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = crate::DatabaseService::new(&directory.join("test.sqlite3"))?;
            for suffix in SUFFIXES {
                let table = format!("usrold_{suffix}");
                db.execute_non_query(&format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT, created_at_ms INTEGER, seen INTEGER, type TEXT)"), &Default::default())?;
                db.execute_non_query(&format!("INSERT INTO {table} (id, created_at, created_at_ms) VALUES ('valid', '2026-04-04T00:00:00.1239Z', NULL), ('invalid', 'not-a-date', NULL)"), &Default::default())?;
            }
            run(&db, &[migration()], &NoopProgress)?;
            assert_eq!(crate::galaxies_migrations::data_version(&db)?, 1);
            for suffix in SUFFIXES {
                let table = format!("usrold_{suffix}");
                let columns =
                    db.execute(&format!("PRAGMA table_info({table})"), &Default::default())?;
                let epoch = columns
                    .iter()
                    .find(|row| row[1] == "created_at_ms")
                    .unwrap();
                assert_eq!(epoch[3], 0);
                assert!(epoch[4].is_null());
                let rows = db.execute(
                    &format!(
                        "SELECT created_at_ms, typeof(created_at_ms) FROM {table} ORDER BY id"
                    ),
                    &Default::default(),
                )?;
                assert_eq!(
                    rows[0],
                    vec![serde_json::json!(0), serde_json::json!("integer")]
                );
                assert_eq!(
                    rows[1],
                    vec![
                        serde_json::json!(1775260800123_i64),
                        serde_json::json!("integer")
                    ]
                );
            }
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }

    #[test]
    fn null_in_nullable_experiment_fails_verification_and_rolls_back() -> Result<()> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-notification-null-verify-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = crate::DatabaseService::new(&directory.join("test.sqlite3"))?;
            db.execute_non_query(
                "CREATE TABLE usra_notifications (id TEXT PRIMARY KEY, created_at TEXT)",
                &Default::default(),
            )?;
            db.execute_non_query("CREATE TABLE usrz_notifications (id TEXT PRIMARY KEY, created_at TEXT, created_at_ms INTEGER)", &Default::default())?;
            db.execute_non_query(
                "INSERT INTO usrz_notifications VALUES ('legacy', '2026-04-04T00:00:00.1239Z', 7)",
                &Default::default(),
            )?;
            // The step succeeds, but a legacy trigger corrupts the value before verify.
            db.execute_non_query("CREATE TRIGGER corrupt_epoch AFTER UPDATE OF created_at_ms ON usrz_notifications WHEN NEW.created_at_ms IS NOT NULL BEGIN UPDATE usrz_notifications SET created_at_ms = NULL WHERE rowid = NEW.rowid; END", &Default::default())?;
            let error = run(&db, &[migration()], &NoopProgress).unwrap_err();
            assert!(
                error.to_string().contains("failed its verification step"),
                "{error}"
            );
            assert_eq!(crate::galaxies_migrations::data_version(&db)?, 0);
            assert_eq!(
                db.execute(
                    "SELECT created_at_ms FROM usrz_notifications",
                    &Default::default()
                )?[0][0],
                7
            );
            let columns =
                db.execute("PRAGMA table_info(usra_notifications)", &Default::default())?;
            assert!(!columns.iter().any(|row| row[1] == "created_at_ms"));
            assert!(db.execute("SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE '%created_ms_id_idx'", &Default::default())?.is_empty());
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }

    #[test]
    fn backfills_all_three_legacy_tables_and_preserves_text() -> Result<()> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("vrcx-notification-epoch-{nonce}"));
        std::fs::create_dir_all(&directory)?;
        let result = (|| {
            let db = crate::DatabaseService::new(&directory.join("test.sqlite3"))?;
            for prefix in ["usrold", "otherowner"] {
                for suffix in SUFFIXES {
                    let table = format!("{prefix}_{suffix}");
                    db.execute_non_query(&format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT, seen INTEGER, type TEXT)"), &Default::default())?;
                    db.execute_non_query(&format!("INSERT INTO {table} (id, created_at) VALUES ('a', '2026-04-04T08:00:00.1239+08:00'), ('b', 'not-a-date'), ('c', NULL)"), &Default::default())?;
                }
            }
            run(&db, &[migration()], &NoopProgress)?;
            assert_eq!(crate::galaxies_migrations::data_version(&db)?, 1);
            assert!(run(&db, &[migration()], &NoopProgress)?.applied.is_empty());
            for prefix in ["usrold", "otherowner"] {
                for suffix in SUFFIXES {
                    let rows = db.execute(
                        &format!(
                            "SELECT created_at, created_at_ms FROM {prefix}_{suffix} ORDER BY id"
                        ),
                        &Default::default(),
                    )?;
                    assert_eq!(rows[0][0], "2026-04-04T08:00:00.1239+08:00");
                    assert_eq!(rows[0][1], 1_775_260_800_123_i64);
                    assert_eq!(rows[1][1], 0);
                    assert_eq!(rows[2][1], 0);
                    let table = format!("{prefix}_{suffix}");
                    let columns =
                        db.execute(&format!("PRAGMA table_info({table})"), &Default::default())?;
                    let epoch = columns
                        .iter()
                        .find(|row| row[1] == "created_at_ms")
                        .unwrap();
                    assert_eq!(epoch[2], "INTEGER");
                    assert_eq!(epoch[3], 1);
                    assert_eq!(epoch[4], "0");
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
                    let plan = db.execute(&format!("EXPLAIN QUERY PLAN SELECT id FROM {prefix}_{suffix} WHERE (created_at_ms, id) < (1775260800123, 'z') ORDER BY created_at_ms DESC, id DESC LIMIT 2"), &Default::default())?;
                    assert!(
                        plan.iter().any(|row| row
                            .get(3)
                            .and_then(|value| value.as_str())
                            .is_some_and(|detail| detail.contains("created_ms_id_idx"))),
                        "{plan:?}"
                    );
                    assert!(
                        !plan.iter().any(|row| row
                            .get(3)
                            .and_then(|value| value.as_str())
                            .is_some_and(|detail| detail.contains("TEMP B-TREE"))),
                        "{plan:?}"
                    );
                }
            }
            Ok(())
        })();
        std::fs::remove_dir_all(directory)?;
        result
    }
}
