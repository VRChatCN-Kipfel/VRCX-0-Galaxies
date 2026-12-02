import { useEffect, useMemo, useRef, useState } from 'react';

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
import { useRuntimeStore } from '@/state/runtimeStore';
import {
    subscribeNotificationRowMutations,
    type NotificationRowMutation
} from '@/state/vrcNotificationStore';

import { useVrccNotificationHistory } from './useVrccNotificationHistory';

const EMPTY_DELTAS = new Map<string, NotificationRowMutation['kind']>();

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
    const endpoint = useRuntimeStore((state) => state.auth.currentUserEndpoint);
    const scopeKey = JSON.stringify([userId, endpoint, enabled]);
    const [deltaState, setDeltaState] = useState<{
        scopeKey: string;
        values: Map<string, NotificationRowMutation['kind']>;
    }>(() => ({ scopeKey, values: new Map() }));
    const windowIds = useMemo(
        () => new Set(history.rows.map((row) => String(row.id))),
        [history.rows]
    );
    const current = useRef({ userId, endpoint, enabled, scopeKey, windowIds });
    current.current = { userId, endpoint, enabled, scopeKey, windowIds };
    useEffect(
        () =>
            subscribeNotificationRowMutations((mutation) => {
                const value = current.current;
                if (
                    !value.enabled ||
                    mutation.scope.currentUserId !== value.userId ||
                    mutation.scope.currentUserEndpoint !==
                        String(value.endpoint ?? '')
                )
                    return;
                setDeltaState((state) => {
                    const values = new Map(
                        state.scopeKey === value.scopeKey ? state.values : []
                    );
                    for (const id of mutation.ids)
                        if (
                            value.windowIds.has(id) &&
                            values.get(id) !== 'deleted' &&
                            !(
                                values.get(id) === 'expired' &&
                                mutation.kind === 'seen'
                            )
                        )
                            values.set(id, mutation.kind);
                    for (const id of values.keys())
                        if (!value.windowIds.has(id)) values.delete(id);
                    return { scopeKey: value.scopeKey, values };
                });
            }),
        []
    );
    useEffect(() => {
        setDeltaState((state) => {
            const values = new Map(
                [...state.values].filter(
                    ([id]) => state.scopeKey === scopeKey && windowIds.has(id)
                )
            );
            return state.scopeKey === scopeKey &&
                values.size === state.values.size
                ? state
                : { scopeKey, values };
        });
    }, [scopeKey, windowIds]);
    const deltas =
        deltaState.scopeKey === scopeKey ? deltaState.values : EMPTY_DELTAS;
    const rows = useMemo(() => {
        const live = new Map(revision.map((row) => [row.id, row]));
        return history.rows
            .filter((row) => deltas.get(String(row.id)) !== 'deleted')
            .map((row) => {
                const current = live.get(row.id);
                const value = current ? { ...row, ...current } : row;
                const delta = deltas.get(String(row.id));
                return delta === 'expired'
                    ? { ...value, expired: true, seen: true }
                    : delta === 'seen'
                      ? { ...value, seen: true }
                      : value;
            });
    }, [history.rows, revision, deltas]);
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
        rows,
        pendingRows,
        rawOldestId: history.rows.at(-1)?.id,
        deltaCount: deltas.size
    };
}
