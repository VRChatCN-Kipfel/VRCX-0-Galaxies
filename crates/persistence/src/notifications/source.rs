//! Shared history source predicates. Preserve the existing SQL semantics deliberately:
//! NULL types belong to neither source, and leading whitespace is not normalized.

pub(super) const VRCHAT_NOTIFICATION_SOURCE_SQL: &str =
    "substr(type, 1, length(@vrcc_type_prefix)) <> @vrcc_type_prefix";
pub(super) const VRCC_NOTIFICATION_SOURCE_SQL: &str =
    "substr(type, 1, length(@vrcc_type_prefix)) = @vrcc_type_prefix";
