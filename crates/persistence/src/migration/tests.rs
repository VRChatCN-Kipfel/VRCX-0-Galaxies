use sea_query::{ColumnDef, Index, Table};

use super::*;
use crate::database::DatabaseService;
use crate::Error;

struct TestDir {
    path: std::path::PathBuf,
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn test_db(name: &str) -> (TestDir, DatabaseService) {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = std::env::temp_dir().join(format!("vrcx0-migration-{name}-{nonce}"));
    std::fs::create_dir_all(&path).unwrap();
    let db = DatabaseService::new(&path.join("test.sqlite3")).unwrap();
    (TestDir { path }, db)
}

fn exec(db: &DatabaseService, sql: &str) {
    db.execute_non_query(sql, &Default::default()).unwrap();
}

fn set_migration_version(db: &DatabaseService, version: i64) {
    exec(db, &format!("PRAGMA user_version = {version}"));
}

fn table_exists(db: &DatabaseService, name: &str) -> bool {
    db.execute(
        &format!("SELECT name FROM sqlite_master WHERE type='table' AND name='{name}'"),
        &Default::default(),
    )
    .map(|rows| !rows.is_empty())
    .unwrap_or(false)
}

fn create_marker_table(version: i64) -> Migration {
    Migration::new(version, "create marker").step(Step::ddl(
        Table::create()
            .table(sea_query::Alias::new(format!("marker_{version}")))
            .col(ColumnDef::new("id").integer().primary_key())
            .to_owned(),
    ))
}

fn per_user_index_migration() -> Migration {
    Migration::new(1, "per-user index").step(Step::per_user("feed_gps", |table| {
        vec![Index::create()
            .name(format!("{table}_user_idx"))
            .table(sea_query::Alias::new(table))
            .col("user_id")
            .to_string(sea_query::SqliteQueryBuilder)]
    }))
}

fn user_index_names(db: &DatabaseService) -> Vec<String> {
    db.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%_user_idx' ORDER BY name",
        &Default::default(),
    )
    .unwrap()
    .iter()
    .filter_map(|row| row.first())
    .filter_map(|value| value.as_str().map(str::to_owned))
    .collect()
}

#[test]
fn applies_pending_migrations_and_advances_version() {
    let (_dir, db) = test_db("apply");

    let report = run(
        &db,
        &[create_marker_table(1), create_marker_table(2)],
        &NoopProgress,
    )
    .unwrap();

    assert_eq!(report.from_version, 0);
    assert_eq!(report.to_version, 2);
    assert_eq!(report.applied, vec![1, 2]);
    assert!(table_exists(&db, "marker_1"));
    assert!(table_exists(&db, "marker_2"));
    assert_eq!(migration_version(&db).unwrap(), 2);
}

#[test]
fn skips_migrations_at_or_below_current_version() {
    let (_dir, db) = test_db("skip");
    set_migration_version(&db, 1);

    let report = run(
        &db,
        &[create_marker_table(1), create_marker_table(2)],
        &NoopProgress,
    )
    .unwrap();

    assert_eq!(report.applied, vec![2]);
    assert!(!table_exists(&db, "marker_1"));
    assert!(table_exists(&db, "marker_2"));
}

#[test]
fn rerunning_is_a_noop() {
    let (_dir, db) = test_db("noop");
    let migrations = || vec![create_marker_table(1)];

    run(&db, &migrations(), &NoopProgress).unwrap();
    let second = run(&db, &migrations(), &NoopProgress).unwrap();

    assert!(second.applied.is_empty());
    assert_eq!(second.to_version, 1);
}

#[test]
fn failed_step_rolls_back_and_keeps_version() {
    let (_dir, db) = test_db("rollback");

    let broken = create_marker_table(1).step(Step::raw("THIS IS NOT SQL"));

    let error = run(&db, &[broken], &NoopProgress).unwrap_err();

    assert!(matches!(error, Error::Database(_)));
    assert!(!table_exists(&db, "marker_1"));
    assert_eq!(migration_version(&db).unwrap(), 0);
}

#[test]
fn failed_verify_rolls_back_the_whole_version() {
    let (_dir, db) = test_db("verify");

    let migration = create_marker_table(1)
        .verify(|_tx, _target| Err(Error::Database("verification failed".into())));

    let error = run(&db, &[migration], &NoopProgress).unwrap_err();

    assert!(matches!(error, Error::Database(_)));
    assert!(!table_exists(&db, "marker_1"));
    assert_eq!(migration_version(&db).unwrap(), 0);
}

#[test]
fn stops_at_first_failure_and_keeps_earlier_versions() {
    let (_dir, db) = test_db("stop");

    let error = run(
        &db,
        &[
            create_marker_table(1),
            Migration::new(2, "broken").step(Step::raw("NOT SQL")),
            create_marker_table(3),
        ],
        &NoopProgress,
    )
    .unwrap_err();

    assert!(matches!(error, Error::Database(_)));
    assert!(table_exists(&db, "marker_1"));
    assert!(!table_exists(&db, "marker_3"));
    assert_eq!(migration_version(&db).unwrap(), 1);
}

#[test]
fn expands_per_user_tables() {
    let (_dir, db) = test_db("per-user");
    for prefix in ["usraaa", "usrbbb"] {
        exec(
            &db,
            &format!("CREATE TABLE {prefix}_feed_gps (id INTEGER PRIMARY KEY, user_id TEXT)"),
        );
    }
    exec(&db, "CREATE TABLE usrccc_feed_bio (id INTEGER PRIMARY KEY)");

    run(&db, &[per_user_index_migration()], &NoopProgress).unwrap();

    assert_eq!(
        user_index_names(&db),
        vec!["usraaa_feed_gps_user_idx", "usrbbb_feed_gps_user_idx"]
    );
}

#[test]
fn ignores_tables_whose_prefix_is_not_a_bare_user_id() {
    let (_dir, db) = test_db("per-user-boundary");
    for table in [
        "usraaa_feed_gps",
        "usraaa_extra_feed_gps",
        "usr_feed_gps",
        "notusr_feed_gps",
        "usrbbb_gps",
    ] {
        exec(
            &db,
            &format!("CREATE TABLE {table} (id INTEGER PRIMARY KEY, user_id TEXT)"),
        );
    }

    run(&db, &[per_user_index_migration()], &NoopProgress).unwrap();

    assert_eq!(user_index_names(&db), vec!["usraaa_feed_gps_user_idx"]);
}

#[test]
fn per_user_custom_receives_table_and_prefix() {
    let (_dir, db) = test_db("per-user-custom");
    exec(&db, "CREATE TABLE usrzzz_feed_gps (id INTEGER PRIMARY KEY)");

    run(
        &db,
        &[
            Migration::new(1, "custom").step(Step::per_user_custom("feed_gps", |tx, target| {
                let table = target.require_table()?;
                assert_eq!(table, "usrzzz_feed_gps");
                assert_eq!(target.user_prefix, Some("usrzzz"));
                tx.execute_non_query(&format!("INSERT INTO {table} (id) VALUES (1)"))?;
                Ok(())
            })),
        ],
        &NoopProgress,
    )
    .unwrap();

    let rows = db
        .execute("SELECT id FROM usrzzz_feed_gps", &Default::default())
        .unwrap();
    assert_eq!(rows.len(), 1);
}

#[test]
fn runs_inside_an_upgrade_work_copy() {
    let (_dir, db) = test_db("work-copy");
    crate::write_vrcx0_schema_version(&db, crate::VRCX0_SCHEMA_VERSION).unwrap();
    db.begin_upgrade_with_progress(
        crate::VRCX0_SCHEMA_VERSION,
        crate::VRCX0_SCHEMA_VERSION,
        None,
        None,
        None,
        |_, _| {},
    )
    .unwrap();

    run(&db, &[create_marker_table(1)], &NoopProgress).unwrap();

    assert!(table_exists(&db, "marker_1"));
    assert_eq!(migration_version(&db).unwrap(), 1);

    db.commit_upgrade().unwrap();

    assert!(table_exists(&db, "marker_1"));
    assert_eq!(migration_version(&db).unwrap(), 1);
}

#[test]
fn preview_reports_pending_without_touching_the_database() {
    let (_dir, db) = test_db("preview");

    let result = preview(&db, &[create_marker_table(1), create_marker_table(2)]).unwrap();

    assert_eq!(result.status, PreviewStatus::Pending);
    assert_eq!(result.current_version, 0);
    assert_eq!(result.target_version, 2);
    assert_eq!(
        result
            .pending
            .iter()
            .map(|entry| entry.version)
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert!(!table_exists(&db, "marker_1"));
}

#[test]
fn preview_detects_newer_schema() {
    let (_dir, db) = test_db("newer");
    set_migration_version(&db, 30);

    let result = preview(&db, &[create_marker_table(1)]).unwrap();

    assert_eq!(result.status, PreviewStatus::NewerSchema);
    assert!(result.pending.is_empty());
}

#[test]
fn run_rejects_a_database_newer_than_the_list() {
    let (_dir, db) = test_db("newer-run");
    set_migration_version(&db, 30);

    let error = run(&db, &[create_marker_table(1)], &NoopProgress).unwrap_err();

    assert!(matches!(error, Error::Database(_)));
    assert_eq!(migration_version(&db).unwrap(), 30);
}

#[test]
fn rejects_migration_versions_below_one() {
    let (_dir, db) = test_db("below-one");

    for list in [
        vec![create_marker_table(0), create_marker_table(1)],
        vec![create_marker_table(-1)],
    ] {
        assert!(matches!(
            run(&db, &list, &NoopProgress).unwrap_err(),
            Error::Database(_)
        ));
        assert!(matches!(
            preview(&db, &list).unwrap_err(),
            Error::Database(_)
        ));
    }
    assert!(!table_exists(&db, "marker_1"));
}

#[test]
fn rejects_unordered_migration_list() {
    let (_dir, db) = test_db("unordered");

    let error = preview(&db, &[create_marker_table(2), create_marker_table(1)]).unwrap_err();

    assert!(matches!(error, Error::Database(_)));
}

#[test]
fn galaxies_store_is_independent_and_preview_is_read_only() {
    for sentinel in [0, 17, 42] {
        let (_dir, db) = test_db("galaxies-independent");
        set_migration_version(&db, sentinel);
        let store = VersionStore::Config(crate::galaxies_migrations::DATA_VERSION_KEY);
        let migrations = [create_marker_table(1)];
        assert_eq!(
            preview_with_store(&db, &migrations, store).unwrap().status,
            PreviewStatus::Pending
        );
        assert!(!table_exists(&db, "configs"));
        run_with_store(&db, &migrations, &NoopProgress, store).unwrap();
        assert_eq!(migration_version(&db).unwrap(), sentinel);
        assert_eq!(crate::galaxies_migrations::data_version(&db).unwrap(), 1);
        assert!(run_with_store(&db, &migrations, &NoopProgress, store)
            .unwrap()
            .applied
            .is_empty());
        assert_eq!(
            crate::config::get_raw(&db, crate::galaxies_migrations::DATA_VERSION_KEY)
                .unwrap()
                .as_deref(),
            Some("1")
        );
    }
}

#[test]
fn galaxies_v2_upgrades_mixed_legacy_notification_tables_once() {
    use crate::galaxies_migrations as galaxies;
    use serde_json::json;

    let (_dir, db) = test_db("galaxies-notification-source");
    exec(
        &db,
        "CREATE TABLE owner_notifications (id TEXT PRIMARY KEY, created_at TEXT, type TEXT)",
    );
    exec(&db, "INSERT INTO owner_notifications (id, type) VALUES ('note', 'vrcc.note.gift'), ('null', NULL)");
    exec(
        &db,
        "CREATE TABLE owner_app_notification_log (id TEXT PRIMARY KEY, created_at TEXT)",
    );
    exec(
        &db,
        "INSERT INTO owner_app_notification_log (id) VALUES ('bare')",
    );
    exec(&db, "CREATE TABLE owner_notifications_v2 (id TEXT PRIMARY KEY, created_at TEXT, type TEXT, seen INTEGER, message TEXT, details TEXT, title TEXT, link TEXT, EVENT_KIND TEXT NOT NULL DEFAULT '')");
    exec(
        &db,
        r#"INSERT INTO owner_notifications_v2 (id, type, message, details, event_kind, title, link) VALUES
        ('vrcc_1', 'vrcc.notice', char(9) || '刚刚有一颗星和你星轨相交。' || char(12288), '{"vrcc":{"url":"https://example.test/notice"}}', '', 'Title', 'vrcc:notifications'),
        ('vrcc_2', 'vrcc.notice', '刚刚有一颗星和你星轨相交！', 'not_json', '', '', ''),
        ('vrcc_3', 'vrcc.notice', '刚刚有一颗星和你星轨相交。', '{"vrcc":{"kind":"future KIND "}}', '', '', ''),
        ('vrcc_4', 'vrcc.notice', '刚刚有一颗星和你星轨相交。', '{"vrcc":{"kind":23}}', '', '', ''),
        ('vrcc_n_1', 'vrcc.notice', '刚刚有一颗星和你星轨相交。', '{"vrcc":{"kind":""}}', '', '', ''),
        ('vrcc_n_2', 'vrcc.note.map', '', '{"vrcc":{"kind":"yq","url":"https://example.test/note"},"other":[1]}', '', '', ''),
        ('vrcc_n_3', 'vrcc.note.gift', '', '{"vrcc":{"kind":"conflict"}}', 'explicit', '', ''),
        ('vrcc_n_4', 'vrcc.note.link', '', '{ invalid', '', '', ''),
        ('other', 'vrcc.future-type', '刚刚有一颗星和你星轨相交。', NULL, '', '', ''),
        ('vrchat', ' VRCC.notice', '刚刚有一颗星和你星轨相交。', '{ "vrcc": { "kind": "leave-alone" } }', '', 'VRChat', 'https://example.test')"#,
    );
    set_migration_version(&db, 17);
    let store = VersionStore::Config(galaxies::DATA_VERSION_KEY);
    let migrations = galaxies::migrations();
    run_with_store(&db, &migrations[..1], &NoopProgress, store).unwrap();
    assert!(
        !crate::database::schema::table_column_names(&db, "owner_notifications_v2")
            .unwrap()
            .contains("source")
    );
    exec(
        &db,
        "CREATE TRIGGER preserve_vrchat_row BEFORE UPDATE ON owner_notifications_v2
        WHEN OLD.id = 'vrchat' BEGIN SELECT RAISE(ABORT, 'VRChat row was rewritten'); END",
    );
    crate::realtime::ensure_realtime_tables(&db, "fresh").unwrap();
    let report = galaxies::run(&db, &NoopProgress).unwrap();
    assert_eq!(report.applied, [2]);
    assert_eq!(migration_version(&db).unwrap(), 17);
    let read = |sql: &str| db.execute(sql, &Default::default()).unwrap();
    assert_eq!(
        read("SELECT type, source, event_kind FROM owner_notifications ORDER BY id"),
        vec![
            vec![json!("vrcc.notice"), json!("vrcc"), json!("gift")],
            vec![json!(null), json!(""), json!("")],
        ]
    );
    assert_eq!(
        read("SELECT source, event_kind FROM owner_app_notification_log"),
        vec![vec![json!(""), json!("")]]
    );
    assert_eq!(
        json!(read(
            "SELECT id, source, type, event_kind, details FROM owner_notifications_v2 ORDER BY id"
        )),
        json!([
            ["other", "vrcc", "vrcc.notice", "", null],
            [
                "vrcc_1",
                "vrcc",
                "vrcc.notice",
                "cross",
                r#"{"vrcc":{"url":"https://example.test/notice"}}"#
            ],
            ["vrcc_2", "vrcc", "vrcc.notice", "", "not_json"],
            [
                "vrcc_3",
                "vrcc",
                "vrcc.notice",
                "future KIND ",
                r#"{"vrcc":{}}"#
            ],
            [
                "vrcc_4",
                "vrcc",
                "vrcc.notice",
                "",
                r#"{"vrcc":{"kind":23}}"#
            ],
            [
                "vrcc_n_1",
                "vrcc",
                "vrcc.notice",
                "",
                r#"{"vrcc":{"kind":""}}"#
            ],
            [
                "vrcc_n_2",
                "vrcc",
                "vrcc.notice",
                "yq",
                r#"{"vrcc":{"url":"https://example.test/note"},"other":[1]}"#
            ],
            [
                "vrcc_n_3",
                "vrcc",
                "vrcc.notice",
                "explicit",
                r#"{"vrcc":{}}"#
            ],
            ["vrcc_n_4", "vrcc", "vrcc.notice", "link", "{ invalid"],
            [
                "vrchat",
                "vrchat",
                " VRCC.notice",
                "",
                r#"{ "vrcc": { "kind": "leave-alone" } }"#
            ],
        ])
    );
    assert_eq!(
        read("SELECT title, link, message FROM owner_notifications_v2 WHERE id = 'vrcc_1'"),
        vec![vec![
            json!("Title"),
            json!("vrcc:notifications"),
            json!("\t刚刚有一颗星和你星轨相交。\u{3000}")
        ]]
    );
    for prefix in ["owner", "fresh"] {
        for suffix in ["notifications", "notifications_v2", "app_notification_log"] {
            let table = format!("{prefix}_{suffix}");
            let indexes = read(&format!("SELECT sql FROM sqlite_schema WHERE tbl_name = '{table}' AND name LIKE '%source%idx' ORDER BY name"));
            assert!(indexes[0][0]
                .as_str()
                .unwrap()
                .contains("(source, created_at_ms DESC, id DESC)"));
            if suffix == "notifications_v2" {
                assert!(indexes[1][0]
                    .as_str()
                    .unwrap()
                    .contains("(source, event_kind, created_at_ms DESC, id DESC)"));
            }
        }
    }
    assert!(galaxies::run(&db, &NoopProgress)
        .unwrap()
        .applied
        .is_empty());
}

#[test]
fn galaxies_v2_verification_rolls_back_notification_rows_and_schema() {
    use crate::galaxies_migrations as galaxies;
    use serde_json::json;

    let (_dir, db) = test_db("galaxies-notification-source-rollback");
    for table in ["ownera_notifications", "ownerz_notifications"] {
        exec(
            &db,
            &format!("CREATE TABLE {table} (id TEXT PRIMARY KEY, created_at TEXT, type TEXT)"),
        );
        exec(
            &db,
            &format!("INSERT INTO {table} (id, type) VALUES ('legacy', 'vrcc.note.invite')"),
        );
    }
    let migrations = galaxies::migrations();
    run_with_store(
        &db,
        &migrations[..1],
        &NoopProgress,
        VersionStore::Config(galaxies::DATA_VERSION_KEY),
    )
    .unwrap();
    exec(&db, "CREATE TRIGGER corrupt_notification_kind AFTER UPDATE OF type ON ownerz_notifications
        BEGIN UPDATE ownerz_notifications SET event_kind = 'unexpected' WHERE rowid = NEW.rowid; END");
    let read = |sql: &str| db.execute(sql, &Default::default()).unwrap();
    let schema_before = read("SELECT name, sql FROM sqlite_schema ORDER BY name");
    let error = galaxies::run(&db, &NoopProgress).unwrap_err();
    assert!(
        error.to_string().contains("failed its verification step"),
        "{error}"
    );
    assert_eq!(galaxies::data_version(&db).unwrap(), 1);
    assert_eq!(
        read("SELECT name, sql FROM sqlite_schema ORDER BY name"),
        schema_before
    );
    assert_eq!(
        read(
            "SELECT type FROM ownera_notifications UNION ALL SELECT type FROM ownerz_notifications"
        ),
        vec![vec![json!("vrcc.note.invite")]; 2]
    );
    exec(&db, "DROP TRIGGER corrupt_notification_kind");
    assert_eq!(galaxies::run(&db, &NoopProgress).unwrap().applied, [2]);
}

#[test]
fn config_store_failure_rolls_back_and_rejects_invalid_markers_and_keys() {
    let (_dir, db) = test_db("galaxies-invalid");
    let store = VersionStore::Config(crate::galaxies_migrations::DATA_VERSION_KEY);
    let broken = create_marker_table(1).verify(|_, _| Err(Error::InvalidData("injected".into())));
    assert!(run_with_store(&db, &[broken], &NoopProgress, store).is_err());
    assert!(!table_exists(&db, "marker_1"));
    assert!(!table_exists(&db, "configs"));
    for key in [
        "vrcx_0_galaxies_dataversion",
        "config:",
        "config:Upper",
        "config:bad'key",
    ] {
        assert!(version_with_store(&db, VersionStore::Config(key)).is_err());
    }
    for value in ["", "-1", "abc", "1.0", "9223372036854775808", " 1"] {
        crate::config::set_string(&db, crate::galaxies_migrations::DATA_VERSION_KEY, value)
            .unwrap();
        assert!(version_with_store(&db, store).is_err(), "{value}");
    }
    crate::config::set_string(&db, crate::galaxies_migrations::DATA_VERSION_KEY, "2").unwrap();
    assert_eq!(
        preview_with_store(&db, &[create_marker_table(1)], store)
            .unwrap()
            .status,
        PreviewStatus::NewerSchema
    );
    assert!(run_with_store(&db, &[create_marker_table(1)], &NoopProgress, store).is_err());
    assert_eq!(version_with_store(&db, store).unwrap(), 2);
    exec(&db, "UPDATE configs SET value=NULL");
    assert!(version_with_store(&db, store).is_err());
}

#[test]
fn config_marker_write_failure_rolls_back_migration_steps() {
    let (_dir, db) = test_db("galaxies-marker-write-failure");
    exec(
        &db,
        "CREATE TABLE configs (key TEXT PRIMARY KEY, value TEXT)",
    );
    exec(&db, "CREATE TRIGGER reject_marker BEFORE INSERT ON configs BEGIN SELECT RAISE(ABORT, 'injected marker failure'); END");
    let store = VersionStore::Config(crate::galaxies_migrations::DATA_VERSION_KEY);
    assert!(run_with_store(&db, &[create_marker_table(1)], &NoopProgress, store).is_err());
    assert!(!table_exists(&db, "marker_1"));
    assert_eq!(version_with_store(&db, store).unwrap(), 0);
}
