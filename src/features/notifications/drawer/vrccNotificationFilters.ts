// SPDX-License-Identifier: MPL-2.0

import { isVrccNotification } from '@/shared/utils/vrccNotification';
import { resolveVrccNotificationEvent } from '@/shared/utils/vrccNotificationEvent';

export const VRCC_NOTIFICATION_FILTERS = [
    'all',
    'relationships',
    'crossings',
    'maps',
    'feed',
    'other'
] as const;

export type VrccNotificationFilter = (typeof VRCC_NOTIFICATION_FILTERS)[number];

type FilterableNotification = Parameters<
    typeof resolveVrccNotificationEvent
>[0];

/** 结构化类型优先，旧交汇文案统一交给临时兼容解析器。 */
export function getVrccNotificationFilter(
    notification: FilterableNotification
): Exclude<VrccNotificationFilter, 'all'> | null {
    if (!isVrccNotification(notification)) return null;
    switch (resolveVrccNotificationEvent(notification).kind) {
        case 'cross':
            return 'crossings';
        case 'link':
        case 'mutual':
        case 'gift':
        case 'invite':
            return 'relationships';
        case 'map':
            return 'maps';
        case 'yq':
            return 'feed';
        default:
            return 'other';
    }
}

export function matchesVrccNotificationFilter(
    notification: FilterableNotification,
    filter: VrccNotificationFilter
): boolean {
    const category = getVrccNotificationFilter(notification);
    return category !== null && (filter === 'all' || category === filter);
}
