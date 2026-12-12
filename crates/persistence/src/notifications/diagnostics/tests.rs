use super::*;
use chrono::{DateTime, Utc};
use serde_json::json;

struct TestDir(std::path::PathBuf);
impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn test_db() -> Result<(TestDir, DatabaseService), Error> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let directory = TestDir(std::env::temp_dir().join(format!(
        "vrcx-notification-diagnostics-{}-{nonce}",
        std::process::id()
    )));
    std::fs::create_dir_all(&directory.0)?;
    let db = DatabaseService::new(&directory.0.join("test.sqlite3"))?;
    Ok((directory, db))
}
fn query(db: &DatabaseService, user: &str) -> Result<NotificationDiagnosticsQueryOutput, Error> {
    notification_diagnostics_query(
        db,
        NotificationDiagnosticsQueryInput {
            user_id: user.into(),
        },
    )
}

#[test]
fn notification_diagnostics_counts_physical_rows_by_current_source_and_storage_class(
) -> Result<(), Error> {
    let (_dir, db) = test_db()?;
    // Real legacy nullable columns, not an impossible NULL insert into the new NOT NULL schema.
    for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
        let table = format!("usrlegacy_{suffix}");
        db.execute_non_query(&format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT, created_at_ms INTEGER, type TEXT, seen INTEGER, expired INTEGER, source TEXT NOT NULL DEFAULT 'vrchat')"), &Default::default())?;
        for (source, row_type) in [("vrchat", "invite"), ("vrcc", "vrcc.notice")] {
            for (index, value) in [
                "NULL",
                "'bad-key'",
                "1.5",
                "X'12'",
                "9223372036854775807",
                "-9223372036854775808",
                "-62167219200001",
                "253402300800000",
                "0",
                "-1",
                "-62167219200000",
                "253402300799999",
                "'123'",
                "1.0",
            ]
            .iter()
            .enumerate()
            {
                db.execute_non_query(&format!("INSERT INTO {table} (id,type,created_at_ms,source) VALUES ('{source}-{index}','{row_type}',{value},'{source}')"), &Default::default())?;
            }
        }
        // Rows without a historical source are excluded; classification uses stored source.
        db.execute_non_query(&format!("INSERT INTO {table} (id,type,created_at_ms,source) VALUES ('nulltype',NULL,NULL,''),('space',' vrcc.notice',NULL,'vrchat'),('upper','VRCC.notice',NULL,'vrchat')"), &Default::default())?;
    }
    let output = query(&db, "usr_legacy")?;
    assert_eq!(
        output.by_source.vrcc,
        NotificationTimestampAnomalyCounts {
            null_count: 3,
            noninteger_count: 9,
            outofrange_count: 12,
            total_count: 24
        }
    );
    assert_eq!(
        output.by_source.vrchat,
        NotificationTimestampAnomalyCounts {
            null_count: 9,
            noninteger_count: 9,
            outofrange_count: 12,
            total_count: 30
        }
    );
    assert!(vrcx_0_core::time::parse_notification_epoch_ms(&output.queried_at).is_some());
    assert_eq!(
        query(&db, "usr_other")?.by_source,
        NotificationDiagnosticsBySource::default()
    );
    assert_eq!(
        query(&db, "  ")?.by_source,
        NotificationDiagnosticsBySource::default()
    );
    assert!(query(&db, "usr_';DROP").is_err());
    let serialized = serde_json::to_value(output).unwrap();
    assert_eq!(serialized["bySource"]["vrcc"]["totalCount"], json!(24));
    Ok(())
}

#[test]
fn notification_diagnostics_new_default_zero_and_true_epoch_zero_are_valid() -> Result<(), Error> {
    let (_dir, db) = test_db()?;
    ensure_realtime_tables(&db, "usrnew")?;
    for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
        let table = format!("usrnew_{suffix}");
        if suffix == "app_notification_log" {
            db.execute_non_query(&format!("INSERT INTO {table} (id,created_at,type,message_key) VALUES ('default','1970-01-01T00:00:00Z','invite','test')"), &Default::default())?;
        } else {
            db.execute_non_query(&format!("INSERT INTO {table} (id,created_at,type) VALUES ('default','1970-01-01T00:00:00Z','invite')"), &Default::default())?;
        }
        assert_eq!(
            db.execute(
                &format!("SELECT created_at_ms, typeof(created_at_ms) FROM {table}"),
                &Default::default()
            )?[0],
            vec![json!(0), json!("integer")]
        );
    }
    assert_eq!(
        query(&db, "usr_new")?.by_source,
        NotificationDiagnosticsBySource::default()
    );
    Ok(())
}

#[test]
fn notification_diagnostics_bounds_match_core_cursor_round_trip() {
    for (key, valid) in [
        (NOTIFICATION_CURSOR_MIN_MS, true),
        (NOTIFICATION_CURSOR_MAX_MS, true),
        (NOTIFICATION_CURSOR_MIN_MS - 1, false),
        (NOTIFICATION_CURSOR_MAX_MS + 1, false),
        (0, true),
        (-1, true),
        (i64::MIN, false),
        (i64::MAX, false),
    ] {
        let round_trip = DateTime::<Utc>::from_timestamp_millis(key)
            .map(vrcx_0_core::time::iso_millis)
            .and_then(|cursor| vrcx_0_core::time::parse_notification_epoch_ms(&cursor));
        assert_eq!(round_trip == Some(key), valid, "key={key}");
        assert_eq!(
            crate::notifications::query::notification_db_cursor(key).is_ok(),
            valid
        );
        assert_eq!(
            (NOTIFICATION_CURSOR_MIN_MS..=NOTIFICATION_CURSOR_MAX_MS).contains(&key),
            valid
        );
    }
}
