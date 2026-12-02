use crate::migration::{Migration, MigrationTx, Step};
use crate::notifications::notification_epoch_ms;
use crate::{Error, Result};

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
                        "ALTER TABLE {table} ADD COLUMN created_at_ms INTEGER"
                    ))?;
                }
                // rowid is an integer selected from SQLite, not interpolated external text.
                for row in tx.query(&format!("SELECT rowid, created_at FROM {table}"))? {
                    let rowid = row
                        .first()
                        .and_then(|value| value.as_i64())
                        .ok_or_else(|| {
                            Error::InvalidData(
                                "Notification migration requires integer rowid".into(),
                            )
                        })?;
                    let ms = notification_epoch_ms(
                        row.get(1).and_then(|value| value.as_str()).unwrap_or(""),
                    );
                    tx.execute_non_query(&format!(
                        "UPDATE {table} SET created_at_ms = {ms} WHERE rowid = {rowid}"
                    ))?;
                }
                for sql in crate::realtime::notification_time_index_statements(&table, v2) {
                    tx.execute_non_query(&sql)?;
                }
            }
            Ok(())
        }))
        .verify(|tx, _| {
            for (table, _) in notification_tables(tx)? {
                for row in tx.query(&format!(
                    "SELECT created_at, created_at_ms, typeof(created_at_ms) FROM {table}"
                ))? {
                    let expected = notification_epoch_ms(
                        row.first().and_then(|value| value.as_str()).unwrap_or(""),
                    );
                    if row.get(1).and_then(|value| value.as_i64()) != Some(expected)
                        || row.get(2).and_then(|value| value.as_str()) != Some("integer")
                    {
                        return Err(Error::InvalidData(format!(
                            "Notification epoch verification failed for {table}"
                        )));
                    }
                }
            }
            Ok(())
        })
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
            db.execute_non_query("CREATE TRIGGER fail_epoch_update BEFORE UPDATE ON usrz_notifications BEGIN SELECT RAISE(ABORT, 'injected failure'); END", &Default::default())?;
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
