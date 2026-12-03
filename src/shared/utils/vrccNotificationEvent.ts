// SPDX-License-Identifier: MPL-2.0

import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';

import { isVrccNotification } from './vrccNotification';

type KnownKind = keyof typeof VRCC_NOTIFICATION_SOURCE.noteTypes;
const KNOWN_KINDS = Object.keys(
    VRCC_NOTIFICATION_SOURCE.noteTypes
) as KnownKind[];
export type VrccNotificationEvent = KnownKind | 'cross';
type EventInput =
    | { type?: string; message?: unknown; details?: Record<string, unknown> }
    | null
    | undefined;

/** 临时显示兼容：只认实机确认的完整交汇文案，禁止关键词/正则模糊分类。
 * 上游请求：https://github.com/vrcc-cc/xingyu-tongpin-api/issues/4
 * 上游提供稳定 kind 后移除本函数；不修改原始通知和数据库类型。
 */
function legacyCrossingEvent(message: unknown): VrccNotificationEvent | null {
    return typeof message === 'string' &&
        message.trim() === '刚刚有一颗星和你星轨相交。'
        ? 'cross'
        : null;
}

export function resolveVrccNotificationEvent(notification: EventInput): {
    kind: VrccNotificationEvent | null;
    source: 'structured' | 'legacy-text' | 'unknown';
} {
    if (!isVrccNotification(notification))
        return { kind: null, source: 'unknown' };
    const type = notification?.type?.trim() ?? '';
    const vrcc = notification?.details?.vrcc;
    const explicitKind =
        vrcc &&
        typeof vrcc === 'object' &&
        'kind' in vrcc &&
        typeof vrcc.kind === 'string'
            ? vrcc.kind.trim()
            : '';
    const typeKind = type.startsWith(VRCC_NOTIFICATION_SOURCE.noteTypePrefix)
        ? type.slice(VRCC_NOTIFICATION_SOURCE.noteTypePrefix.length)
        : '';
    const kind = typeKind || explicitKind;
    if (kind) {
        return {
            kind: KNOWN_KINDS.includes(kind as (typeof KNOWN_KINDS)[number])
                ? (kind as VrccNotificationEvent)
                : null,
            source: 'structured'
        };
    }
    if (type !== VRCC_NOTIFICATION_SOURCE.noticeType)
        return { kind: null, source: 'unknown' };
    const fallback = legacyCrossingEvent(notification?.message);
    return { kind: fallback, source: fallback ? 'legacy-text' : 'unknown' };
}
