//! 本应用通知行的星遇来源契约，不是上游 API 协议或 activity 设置目录。
//!
//! ID 编号空间与行 type 的语义分开；所有值通过现有 Tauri Specta 常量导出。

use serde::Serialize;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VrccNotificationIdPrefixes {
    /// Notice 编号；已读游标只匹配该前缀后非空的纯数字后缀。
    /// 同时是整个站外 ID 家族的前缀，但不能据此把 note 当作 notice。
    pub notice: &'static str,
    /// Notes 独立编号空间；即使未知 kind 回退通用 type，ID 也不改变。
    pub note: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct VrccNotificationNoteTypes {
    /// 有人连了你。
    pub link: &'static str,
    /// 互相连上。
    pub mutual: &'static str,
    /// 礼物。
    pub gift: &'static str,
    /// 邀请。
    pub invite: &'static str,
    /// 星友圈。
    pub yq: &'static str,
    /// 地图评分。
    pub map: &'static str,
    /// 关于我。
    pub about: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VrccNotificationSource {
    pub id_prefixes: VrccNotificationIdPrefixes,
    /// 来源识别用开放前缀；未来未知 type 也属于星遇来源。
    pub type_prefix: &'static str,
    /// 通用提醒与未知 note kind 的回退，不是七种 activity 设置。
    pub notice_type: &'static str,
    /// 结构化 note kind 解析用前缀，不能用于 ID 或整个来源识别。
    pub note_type_prefix: &'static str,
    pub note_types: VrccNotificationNoteTypes,
}

impl VrccNotificationSource {
    pub fn note_row_type(&self, kind: &str) -> &'static str {
        match kind.trim() {
            "link" => self.note_types.link,
            "mutual" => self.note_types.mutual,
            "gift" => self.note_types.gift,
            "invite" => self.note_types.invite,
            "yq" => self.note_types.yq,
            "map" => self.note_types.map,
            "about" => self.note_types.about,
            _ => self.notice_type,
        }
    }
}

/// 唯一值定义；后端引用字段，前端引用由 Builder::constant 导出的字面量值。
pub const VRCC_NOTIFICATION_SOURCE: VrccNotificationSource = VrccNotificationSource {
    id_prefixes: VrccNotificationIdPrefixes {
        notice: "vrcc_",
        note: "vrcc_n_",
    },
    type_prefix: "vrcc.",
    notice_type: "vrcc.notice",
    note_type_prefix: "vrcc.note.",
    note_types: VrccNotificationNoteTypes {
        link: "vrcc.note.link",
        mutual: "vrcc.note.mutual",
        gift: "vrcc.note.gift",
        invite: "vrcc.note.invite",
        yq: "vrcc.note.yq",
        map: "vrcc.note.map",
        about: "vrcc.note.about",
    },
};

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn serialized_source_keeps_id_and_type_domains_separate() {
        assert_eq!(
            serde_json::to_value(VRCC_NOTIFICATION_SOURCE).unwrap(),
            json!({
                "idPrefixes": { "notice": "vrcc_", "note": "vrcc_n_" },
                "typePrefix": "vrcc.",
                "noticeType": "vrcc.notice",
                "noteTypePrefix": "vrcc.note.",
                "noteTypes": {
                    "link": "vrcc.note.link", "mutual": "vrcc.note.mutual",
                    "gift": "vrcc.note.gift", "invite": "vrcc.note.invite",
                    "yq": "vrcc.note.yq", "map": "vrcc.note.map",
                    "about": "vrcc.note.about"
                }
            })
        );
    }

    #[test]
    fn seven_note_types_are_distinct_and_unknown_kind_stays_generic() {
        let source = VRCC_NOTIFICATION_SOURCE;
        let kinds = ["link", "mutual", "gift", "invite", "yq", "map", "about"];
        let types = kinds.map(|kind| source.note_row_type(kind));
        assert_eq!(
            types
                .into_iter()
                .collect::<std::collections::HashSet<_>>()
                .len(),
            7
        );
        for (kind, row_type) in kinds.into_iter().zip(types) {
            assert!(row_type.starts_with(source.type_prefix));
            assert_eq!(row_type.strip_prefix(source.note_type_prefix), Some(kind));
            assert_ne!(row_type, source.notice_type);
        }
        assert_eq!(source.note_row_type(" mutual "), source.note_types.mutual);
        for kind in ["", "brand-new", "cross"] {
            assert_eq!(source.note_row_type(kind), source.notice_type);
        }
        assert_ne!(
            format!("{}42", source.id_prefixes.notice),
            format!("{}42", source.id_prefixes.note)
        );
        assert!(source
            .id_prefixes
            .note
            .starts_with(source.id_prefixes.notice));
    }
}
