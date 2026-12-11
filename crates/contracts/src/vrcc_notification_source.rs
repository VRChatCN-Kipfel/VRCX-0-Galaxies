//! Shared identifiers for Orbitune notification rows and their upstream event kinds.

use serde::Serialize;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VrccNotificationIdPrefixes {
    /// The read cursor matches this prefix followed by a non-empty decimal number.
    pub notice: &'static str,
    /// Notes have a separate identity and never participate in the notice cursor.
    pub note: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VrccNotificationSource {
    pub source: &'static str,
    pub id_prefixes: VrccNotificationIdPrefixes,
    pub notice_type: &'static str,
    /// Known notice and note kinds. The database also accepts future values.
    pub kinds: &'static [&'static str],
}

pub const VRCC_NOTIFICATION_SOURCE: VrccNotificationSource = VrccNotificationSource {
    source: "vrcc",
    id_prefixes: VrccNotificationIdPrefixes {
        notice: "vrcc_",
        note: "vrcc_n_",
    },
    notice_type: "vrcc.notice",
    kinds: &[
        "link", "mutual", "gift", "invite", "yq", "map", "about", "cross", "today", "chat", "xd",
        "support",
    ],
};
