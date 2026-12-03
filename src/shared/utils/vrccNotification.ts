// SPDX-License-Identifier: MPL-2.0

import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';

/** 通用提醒 type，值由 Rust source contract 生成。 */
export const VRCC_NOTIFICATION_TYPE = VRCC_NOTIFICATION_SOURCE.noticeType;

/**
 * 站外提醒的 type 前缀。
 *
 * `vrcc.notice` 是通用提醒，`vrcc.note.<kind>` 是 `me/notes` 细分出来的族
 * （`link` / `mutual` / `gift` / `invite` / `yq` / `map` / `about`）。两者都
 * 属于站外来源，所以判定按前缀而不是等值——**新增一种 kind 时这里不用改**。
 */
const VRCC_NOTIFICATION_TYPE_PREFIX = VRCC_NOTIFICATION_SOURCE.typePrefix;

/**
 * 站外提醒的落点 scheme。
 *
 * 写进行里的实际值是 `vrcc:notifications`；这里只按 scheme 判，所以将来
 * 多出别的站外落点（例如指向某一位星）时不必再改这一处。
 */
const VRCC_LINK_SCHEME = 'vrcc:';

type NotificationTypeLike = { link?: string; type?: string } | null | undefined;

/** 这一行是不是站外提醒。 */
export function isVrccNotification(
    notification: NotificationTypeLike
): boolean {
    return String(notification?.type || '')
        .trim()
        .startsWith(VRCC_NOTIFICATION_TYPE_PREFIX);
}

/** 这个 link 是不是跳回本应用的指令（而不是要交给浏览器的地址）。 */
export function isVrccNotificationLink(link: unknown): boolean {
    return String(link || '')
        .trim()
        .startsWith(VRCC_LINK_SCHEME);
}
