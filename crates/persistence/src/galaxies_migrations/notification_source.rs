use super::notification_epoch::notification_tables;
use crate::database::schema::{notification_source_indexes, NOTIFICATION_SOURCE_COLUMNS};
use crate::migration::{Migration, MigrationTx, Step};
use crate::{Error, Result};

pub(super) fn migration() -> Migration {
    Migration::new(2, "notification source and event kind")
        .step(Step::custom(|tx, _| {
            for (table, v2) in notification_tables(tx)? {
                let columns = NotificationColumns::read(tx, &table)?;
                for (column, definition) in NOTIFICATION_SOURCE_COLUMNS {
                    if !columns.contains(column) {
                        tx.execute_non_query(&format!(
                            "ALTER TABLE {table} ADD COLUMN {column} {definition}"
                        ))?;
                    }
                }

                let notification_type = columns.expression("type");
                tx.execute_non_query(&format!(
                    "UPDATE {table} SET source = ''
                     WHERE {notification_type} IS NULL AND source IS NOT ''"
                ))?;
                if columns.contains("type") {
                    backfill_vrcc(tx, &table, &columns)?;
                }
                for sql in notification_source_indexes(&table, v2) {
                    tx.execute_non_query(&sql)?;
                }
            }
            Ok(())
        }))
        .verify(|tx, _| {
            for (table, _) in notification_tables(tx)? {
                let columns = NotificationColumns::read(tx, &table)?;
                if columns.contains("type") {
                    verify_vrcc(tx, &table, &columns)?;
                }
                let notification_type = columns.expression("type");
                verify_empty(
                    tx,
                    &table,
                    &format!(
                        "SELECT 1 FROM {table}
                         WHERE typeof(source) <> 'text' OR typeof(event_kind) <> 'text'
                            OR source IS NOT CASE
                                WHEN {notification_type} IS NULL THEN ''
                                WHEN {notification_type} COLLATE BINARY = 'vrcc.notice' THEN 'vrcc'
                                ELSE 'vrchat' END
                            OR (substr({notification_type}, 1, 5) = 'vrcc.'
                                AND {notification_type} COLLATE BINARY <> 'vrcc.notice')
                         LIMIT 1"
                    ),
                )?;
            }
            Ok(())
        })
}

fn backfill_vrcc(tx: &dyn MigrationTx, table: &str, columns: &NotificationColumns) -> Result<()> {
    let expected = format!("temp.{table}_galaxies_source_v2");
    let details = columns.expression("details");
    let message = columns.expression("message");
    // Keep only changed VRCC rows in the temporary plan so verify can detect changes made by
    // legacy AFTER UPDATE triggers. Match the old UI's JavaScript trim whitespace when
    // checking the exact crossing template.
    tx.execute_non_query(&format!(
        "CREATE TEMP TABLE {expected} AS
         WITH legacy AS (
             SELECT rowid AS notification_rowid, id, type, source, event_kind,
                    {message} AS message, {details} AS details,
                    CASE WHEN typeof({details}) = 'text' AND json_valid({details})
                         THEN {details} ELSE '{{}}' END AS valid_details
             FROM {table} WHERE substr(type, 1, 5) = 'vrcc.'
         ), kinds AS (
             SELECT *, CASE WHEN json_type(valid_details, '$.vrcc.kind') = 'text'
                            THEN json_extract(valid_details, '$.vrcc.kind') END AS details_kind
             FROM legacy
         ), classified AS (
             SELECT *, COALESCE(
                 NULLIF(event_kind COLLATE BINARY, ''),
                 NULLIF(details_kind, ''),
                 CASE WHEN substr(type, 1, 10) = 'vrcc.note.' THEN NULLIF(substr(type, 11), '') END,
                 CASE WHEN type COLLATE BINARY = 'vrcc.notice' AND source IS NOT 'vrcc'
                          AND COALESCE(substr(id, 1, 7), '') <> 'vrcc_n_'
                          AND (json_type(valid_details, '$.vrcc.kind') IS NULL OR details_kind = '')
                          AND trim(message, char(9, 10, 11, 12, 13, 32, 160, 5760,
                                   8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202,
                                   8232, 8233, 8239, 8287, 12288, 65279)) COLLATE BINARY
                              = '刚刚有一颗星和你星轨相交。'
                      THEN 'cross' END,
                 ''
             ) AS migrated_kind FROM kinds
         ), finished AS (
             SELECT *, CASE WHEN details_kind <> ''
                            THEN json_remove(valid_details, '$.vrcc.kind')
                            ELSE details END AS migrated_details
             FROM classified
         )
         SELECT notification_rowid, migrated_kind, migrated_details FROM finished
         WHERE source IS NOT 'vrcc' OR type COLLATE BINARY IS NOT 'vrcc.notice'
            OR event_kind COLLATE BINARY IS NOT migrated_kind
            OR details COLLATE BINARY IS NOT migrated_details"
    ))?;
    let details_update = if columns.contains("details") {
        ", details = expected.migrated_details"
    } else {
        ""
    };
    tx.execute_non_query(&format!(
        "UPDATE {table} SET type = 'vrcc.notice', source = 'vrcc',
                event_kind = expected.migrated_kind{details_update}
         FROM {expected} AS expected WHERE {table}.rowid = expected.notification_rowid"
    ))?;
    Ok(())
}

fn verify_vrcc(tx: &dyn MigrationTx, table: &str, columns: &NotificationColumns) -> Result<()> {
    let expected = format!("temp.{table}_galaxies_source_v2");
    let details_check = if columns.contains("details") {
        "OR expected.migrated_details IS NOT notification.details"
    } else {
        ""
    };
    verify_empty(
        tx,
        table,
        &format!(
            "SELECT 1 FROM {expected} AS expected
             LEFT JOIN {table} AS notification ON notification.rowid = expected.notification_rowid
             WHERE notification.type COLLATE BINARY IS NOT 'vrcc.notice'
                OR notification.source COLLATE BINARY IS NOT 'vrcc'
                OR expected.migrated_kind IS NOT notification.event_kind {details_check}
             LIMIT 1"
        ),
    )?;
    tx.execute_non_query(&format!("DROP TABLE {expected}"))?;
    Ok(())
}

fn verify_empty(tx: &dyn MigrationTx, table: &str, sql: &str) -> Result<()> {
    if !tx.query(sql)?.is_empty() {
        return Err(Error::InvalidData(format!(
            "Notification source and event kind verification failed for {table}"
        )));
    }
    Ok(())
}

struct NotificationColumns(Vec<String>);

impl NotificationColumns {
    fn read(tx: &dyn MigrationTx, table: &str) -> Result<Self> {
        Ok(Self(
            tx.query(&format!("PRAGMA table_info({table})"))?
                .iter()
                .filter_map(|row| row.get(1)?.as_str().map(str::to_owned))
                .collect(),
        ))
    }

    fn contains(&self, name: &str) -> bool {
        self.0
            .iter()
            .any(|column| column.eq_ignore_ascii_case(name))
    }

    fn expression<'a>(&self, name: &'a str) -> &'a str {
        if self.contains(name) {
            name
        } else {
            "NULL"
        }
    }
}
