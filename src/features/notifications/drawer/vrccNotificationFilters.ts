// SPDX-License-Identifier: MPL-2.0

import { isVrccNotification } from '@/shared/utils/vrccNotification';
import {
    resolveVrccNotificationEvent,
    type VrccNotificationEvent
} from '@/shared/utils/vrccNotificationEvent';

export const VRCC_NOTIFICATION_FILTERS = [
    'all',
    'relationships',
    'crossings',
    'daily',
    'maps',
    'feed',
    'chat',
    'xd',
    'support',
    'other'
] as const;

export type VrccNotificationFilter = (typeof VRCC_NOTIFICATION_FILTERS)[number];
type VrccCategory = Exclude<VrccNotificationFilter, 'all'>;

const categoryKinds: Record<VrccCategory, readonly VrccNotificationEvent[]> = {
    relationships: ['link', 'mutual', 'gift', 'invite'],
    crossings: ['cross'],
    daily: ['today'],
    maps: ['map'],
    feed: ['yq'],
    chat: ['chat'],
    xd: ['xd'],
    support: ['support'],
    other: ['about']
};

export function getVrccNotificationQueryFilter(
    filter: VrccNotificationFilter
): {
    vrccKinds?: readonly VrccNotificationEvent[];
    vrccOther?: boolean;
} {
    if (filter === 'all') return {};
    return {
        vrccKinds: categoryKinds[filter],
        ...(filter === 'other' ? { vrccOther: true } : {})
    };
}

/** 本地回退的类别与历史查询共用同一份种类映射。 */
export function matchesVrccNotificationFilter(
    notification: Parameters<typeof resolveVrccNotificationEvent>[0],
    filter: VrccNotificationFilter
): boolean {
    if (!isVrccNotification(notification)) return false;
    if (filter === 'all') return true;
    const kind = resolveVrccNotificationEvent(notification);
    return kind ? categoryKinds[filter].includes(kind) : filter === 'other';
}
