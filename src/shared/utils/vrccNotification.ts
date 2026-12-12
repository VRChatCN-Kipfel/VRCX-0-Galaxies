// SPDX-License-Identifier: MPL-2.0

import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';

/**
 * 站外提醒的落点 scheme。
 *
 * 写进行里的实际值是 `vrcc:notifications`；这里只按 scheme 判，所以将来
 * 多出别的站外落点（例如指向某一位星）时不必再改这一处。
 */
const VRCC_LINK_SCHEME = 'vrcc:';

type NotificationTypeLike =
    | { source?: string; type?: string }
    | null
    | undefined;

/** 这一行是不是站外提醒。 */
export function isVrccNotification(
    notification: NotificationTypeLike
): boolean {
    return notification?.source === VRCC_NOTIFICATION_SOURCE.source;
}

/** 这个 link 是不是跳回本应用的指令（而不是要交给浏览器的地址）。 */
export function isVrccNotificationLink(link: unknown): boolean {
    return String(link || '')
        .trim()
        .startsWith(VRCC_LINK_SCHEME);
}
