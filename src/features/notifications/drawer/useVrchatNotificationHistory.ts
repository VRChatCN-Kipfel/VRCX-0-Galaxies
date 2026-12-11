import {
    queryVrchatNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';

import { useVrccNotificationHistory } from './useVrccNotificationHistory';

/** 独立有界历史，不把历史页合回角标/24h分类store。只同步窗口内行的动作结果。 */
export function useVrchatNotificationHistory(
    userId: string | undefined,
    enabled: boolean,
    revision: readonly NotificationRow[]
) {
    return useVrccNotificationHistory(
        userId,
        enabled,
        revision,
        '',
        'all',
        queryVrchatNotifications
    );
}
