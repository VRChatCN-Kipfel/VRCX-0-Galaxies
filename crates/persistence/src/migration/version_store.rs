use crate::common::ParamsBuilder;
use crate::database::DatabaseWriteTransaction;
use crate::{DatabaseService, Error, Result};

/// Selects a migration namespace. Existing runner APIs always use Pragma.
#[derive(Clone, Copy, Debug)]
pub enum VersionStore {
    Pragma,
    /// A canonical configs key, not a logical key requiring prefix expansion.
    Config(&'static str),
}

impl VersionStore {
    fn validate(self) -> Result<()> {
        if let Self::Config(key) = self {
            if !key.starts_with("config:")
                || key.len() == 7
                || key
                    .strip_prefix("config:")
                    .is_some_and(|suffix| suffix.contains(':'))
                || key
                    .bytes()
                    .any(|ch| !matches!(ch, b'a'..=b'z' | b'0'..=b'9' | b'_' | b':' | b'.' | b'-'))
                || vrcx_0_contracts::resolve_config_key(key) != key
            {
                return Err(Error::InvalidData(
                    "Migration version store requires a canonical config key".into(),
                ));
            }
        }
        Ok(())
    }

    pub(super) fn write(self, tx: &DatabaseWriteTransaction<'_>, version: i64) -> Result<()> {
        self.validate()?;
        match self {
            Self::Pragma => {
                tx.execute_non_query(
                    &format!("PRAGMA user_version = {version}"),
                    &Default::default(),
                )?;
            }
            Self::Config(key) => {
                tx.execute_non_query(
                    "CREATE TABLE IF NOT EXISTS configs (key TEXT PRIMARY KEY, value TEXT)",
                    &Default::default(),
                )?;
                tx.execute_non_query(
                    "INSERT INTO configs (key,value) VALUES (@key,@value) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    &ParamsBuilder::new().set("key", key).set("value", version.to_string()).build(),
                )?;
            }
        }
        Ok(())
    }
}

/// Read-only, including when configs does not yet exist. Missing key means version zero;
/// a present malformed marker fails closed instead of silently rerunning migrations.
pub fn version_with_store(db: &DatabaseService, store: VersionStore) -> Result<i64> {
    store.validate()?;
    match store {
        VersionStore::Pragma => Ok(db
            .execute("SELECT * FROM pragma_user_version", &Default::default())?
            .first()
            .and_then(|row| row.first())
            .and_then(|value| value.as_i64())
            .unwrap_or(0)),
        VersionStore::Config(key) => {
            if db
                .execute(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='configs'",
                    &Default::default(),
                )?
                .is_empty()
            {
                return Ok(0);
            }
            let rows = db.execute(
                "SELECT value FROM configs WHERE key=@key",
                &ParamsBuilder::new().set("key", key).build(),
            )?;
            let Some(row) = rows.first() else {
                return Ok(0);
            };
            let invalid = || Error::InvalidData(format!("Invalid migration data version at {key}"));
            let value = row
                .first()
                .and_then(|value| value.as_str())
                .ok_or_else(invalid)?;
            if value.is_empty() || !value.bytes().all(|ch| ch.is_ascii_digit()) {
                return Err(invalid());
            }
            value.parse::<i64>().map_err(|_| invalid())
        }
    }
}
