//! Galaxies-only data migrations. This version line never occupies PRAGMA user_version.
//! Published entries are append-only.
use crate::migration::{self, Migration, Preview, ProgressSink, Report, VersionStore};
use crate::{DatabaseService, Result};

mod notification_epoch;
mod notification_source;

pub const DATA_VERSION_KEY: &str = "config:vrcx_0_galaxies_dataversion";
const STORE: VersionStore = VersionStore::Config(DATA_VERSION_KEY);

pub fn migrations() -> Vec<Migration> {
    vec![
        notification_epoch::migration(),
        notification_source::migration(),
    ]
}

pub fn data_version(db: &DatabaseService) -> Result<i64> {
    migration::version_with_store(db, STORE)
}

pub fn preview(db: &DatabaseService) -> Result<Preview> {
    migration::preview_with_store(db, &migrations(), STORE)
}

pub fn run(db: &DatabaseService, sink: &dyn ProgressSink) -> Result<Report> {
    migration::run_with_store(db, &migrations(), sink, STORE)
}
