//! 本应用星遇通知行的标识契约。
//!
//! 不是上游 API 协议，也不是 activity 设置目录：`source`、`notice_type`、`kinds`
//! 只描述库里怎么写、界面怎么筛。改这里不影响上游接口，也不改变设置页的开关粒度。

use serde::Serialize;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VrccNotificationIdPrefixes {
    /// 已读游标只匹配该前缀后非空的纯数字后缀。
    pub notice: &'static str,
    /// 通知记录另有一套编号空间，不参与提醒游标。
    pub note: &'static str,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VrccNotificationSource {
    /// 站外来源名，写入 `source` 列。
    pub source: &'static str,
    pub id_prefixes: VrccNotificationIdPrefixes,
    /// 通用提醒与未知 kind 的回退类型。设置页与覆盖层仍只有一个 `vrcc.notice`
    /// 开关，细分只发生在行的事件种类上。
    pub notice_type: &'static str,
    /// 已知提醒与通知记录的事件种类。库里也接受将来新增的值。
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
