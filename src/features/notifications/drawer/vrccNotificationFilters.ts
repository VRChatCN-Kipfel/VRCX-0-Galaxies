// SPDX-License-Identifier: MPL-2.0

import { isVrccNotification } from '@/shared/utils/vrccNotification';

export const VRCC_NOTIFICATION_FILTERS = [
    'all',
    'relationships',
    'maps',
    'feed',
    'other'
] as const;

export type VrccNotificationFilter = (typeof VRCC_NOTIFICATION_FILTERS)[number];

type FilterableNotification = { type?: string } | null | undefined;

/** 只依据已落库的类型分类；通用提醒不从正文猜测事件。 */
export function getVrccNotificationFilter(
    notification: FilterableNotification
): Exclude<VrccNotificationFilter, 'all'> | null {
    if (!isVrccNotification(notification)) return null;
    switch (notification?.type?.trim()) {
        case 'vrcc.note.link':
        case 'vrcc.note.mutual':
        case 'vrcc.note.gift':
        case 'vrcc.note.invite':
            return 'relationships';
        case 'vrcc.note.map':
            return 'maps';
        case 'vrcc.note.yq':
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
