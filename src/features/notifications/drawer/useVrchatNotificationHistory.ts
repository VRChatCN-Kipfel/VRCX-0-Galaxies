import { useMemo } from 'react';

import {
    queryVrchatNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import {
    canIgnoreNotificationLocally,
    getNotificationLifecycleBucket
} from '@/shared/utils/notificationLifecycle';
import {
    isNotificationExpired,
    isUnseenNotification
} from '@/shared/utils/notificationSeen';
import { isVrccNotification } from '@/shared/utils/vrccNotification';

import { useVrccNotificationHistory } from './useVrccNotificationHistory';

/** 独立有界历史，不把历史页合回角标/24h分类store。只同步窗口内行的动作结果。 */
export function useVrchatNotificationHistory(
    userId: string | undefined,
    enabled: boolean,
    revision: readonly NotificationRow[]
) {
    const history = useVrccNotificationHistory(
        userId,
        enabled,
        revision,
        '',
        queryVrchatNotifications
    );
    // Pending actions remain reachable even when their timestamp predates the
    // page window. They are business state, not extra cached history pages.
    const pendingRows = useMemo(
        () =>
            enabled
                ? revision.filter(
                      (row) =>
                          !isVrccNotification(row) &&
                          getNotificationLifecycleBucket(row.type) ===
                              'action' &&
                          !isNotificationExpired(row) &&
                          (isUnseenNotification(row) ||
                              canIgnoreNotificationLocally(row.type))
                  )
                : [],
        [enabled, revision]
    );
    return {
        ...history,
        pendingRows,
        rawOldestId: history.rawOldestId
    };
}
