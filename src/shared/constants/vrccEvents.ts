// SPDX-License-Identifier: MPL-2.0

/**
 * 星遇同频发给前端的事件名。
 *
 * 与 Rust 侧 `runtime-host-desktop::vrcc` 的 `VRCC_NOTICES_CHANGED_EVENT` /
 * `VRCC_CONNECTION_CHANGED_EVENT` **必须逐字一致**。放在这里而不是各调用点
 * 各写一份字面量：订阅方现在有三个（星遇页面、通知中心、侧边栏角标），
 * 拼错一个不会报错，只会在真机上表现为「事件没到」。
 *
 * 两个事件都**不带数据**：玩家内容不经手事件层。收到只代表「该重读一次」，
 * 读数走命令。
 */

/** 有新提醒，或未读数变了。 */
export const VRCC_NOTICES_CHANGED_EVENT = 'vrccNoticesChanged';

/** 连接状态变了（目前只在令牌被判失效、本地清掉时发）。 */
export const VRCC_CONNECTION_CHANGED_EVENT = 'vrccConnectionChanged';
