// SPDX-License-Identifier: MPL-2.0

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { isRecord } from '@/shared/utils/record';
import { resolveVrccNotificationEvent } from '@/shared/utils/vrccNotificationEvent';

const VRCC_HOME = 'https://vrcc.cc/match';
const VRCC_INBOX = 'https://vrcc.cc/match/?tab=inbox';

type VrccNotificationTarget =
    | { kind: 'world'; worldId: string }
    | { kind: 'tab'; tab: 'crossings' | 'maps' | 'mutuals' | 'me' }
    | { kind: 'external'; url: string };

/** 只允许 `https://vrcc.cc`。其他主机一律拒绝。带用户名、密码或非默认端口也拒绝。 */
export function getSafeVrccNotificationUrl(value: unknown): string | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const url = new URL(value.trim());
        if (
            url.protocol !== 'https:' ||
            url.hostname !== 'vrcc.cc' ||
            url.username ||
            url.password ||
            url.port
        ) {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

export function getVrccNotificationWorldId(link: string | undefined) {
    return /^vrcc:map:(wrld_[A-Za-z0-9_-]+)$/.exec(link?.trim() ?? '')?.[1];
}

export function getVrccNotificationTarget(
    notification: NotificationRow | null | undefined
): VrccNotificationTarget {
    const event = resolveVrccNotificationEvent(notification);
    if (event === 'cross') return { kind: 'tab', tab: 'crossings' };

    const worldId = getVrccNotificationWorldId(notification?.link);
    if (worldId) return { kind: 'world', worldId };
    if (event === 'map') return { kind: 'tab', tab: 'maps' };

    const detail = notification?.details?.vrcc;
    const url = isRecord(detail)
        ? getSafeVrccNotificationUrl(detail.url)
        : null;
    if (url) return { kind: 'external', url };
    // 下面三条只带页签参数：官网据此决定页面，并按账号校验模块权限。
    switch (event) {
        case 'mutual':
            return { kind: 'tab', tab: 'mutuals' };
        case 'about':
            return { kind: 'tab', tab: 'me' };
        case 'today':
            return { kind: 'external', url: `${VRCC_HOME}/?tab=today` };
        case 'xd':
            return { kind: 'external', url: `${VRCC_HOME}/?tab=xd` };
        case 'support':
            return { kind: 'external', url: `${VRCC_HOME}/?support` };
        case 'link':
        case 'chat':
            return { kind: 'external', url: VRCC_INBOX };
        default:
            return { kind: 'external', url: VRCC_HOME };
    }
}
