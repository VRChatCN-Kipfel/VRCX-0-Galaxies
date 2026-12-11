import {
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore
} from 'react';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import {
    getNotificationScopeGeneration,
    subscribeNotificationScope
} from '@/services/vrcNotificationService';
import {
    subscribeNotificationRowMutations,
    type NotificationRowMutation
} from '@/services/vrcNotificationService';
import { useRuntimeStore } from '@/state/runtimeStore';

const EMPTY_DELTAS = new Map<string, NotificationRowMutation['kind']>();
export function useNotificationHistoryOverlay(
    userId: string | undefined,
    enabled: boolean,
    rawRows: NotificationRow[],
    revision: readonly NotificationRow[],
    identity = ''
) {
    const scopeGeneration = useSyncExternalStore(
        subscribeNotificationScope,
        getNotificationScopeGeneration
    );
    const endpoint = useRuntimeStore((state) => state.auth.currentUserEndpoint);
    const scopeKey = JSON.stringify([
        userId,
        endpoint,
        scopeGeneration,
        enabled,
        identity
    ]);
    const [deltaState, setDeltaState] = useState<{
        scopeKey: string;
        values: Map<string, NotificationRowMutation['kind']>;
    }>(() => ({ scopeKey, values: new Map() }));
    const windowIds = useMemo(
        () => new Set(rawRows.map((row) => String(row.id))),
        [rawRows]
    );
    const current = useRef({
        userId,
        endpoint,
        enabled,
        scopeKey,
        scopeGeneration,
        windowIds
    });
    useLayoutEffect(() => {
        current.current = {
            userId,
            endpoint,
            enabled,
            scopeKey,
            scopeGeneration,
            windowIds
        };
    }, [userId, endpoint, enabled, scopeKey, scopeGeneration, windowIds]);
    useEffect(
        () =>
            subscribeNotificationRowMutations((mutation) => {
                const value = current.current;
                if (
                    !value.enabled ||
                    mutation.scope.generation !== value.scopeGeneration ||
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
    }, [scopeKey, scopeGeneration, windowIds]);
    const deltas =
        deltaState.scopeKey === scopeKey ? deltaState.values : EMPTY_DELTAS;
    const rows = useMemo(() => {
        const live = new Map(revision.map((row) => [row.id, row]));
        return rawRows
            .filter((row) => deltas.get(String(row.id)) !== 'deleted')
            .map((row) => {
                const current = live.get(row.id);
                const value = current
                    ? {
                          ...row,
                          ...current,
                          // 来源和事件种类由当前数据库窗口决定。
                          source: row.source ?? current.source,
                          eventKind: row.eventKind ?? current.eventKind,
                          // A bounded persisted reconcile may be newer than the
                          // limited store snapshot. Do not revive its old red dot.
                          seen: row.seen === true ? true : current.seen,
                          expired: row.expired === true ? true : current.expired
                      }
                    : row;
                const delta = deltas.get(String(row.id));
                return delta === 'expired'
                    ? { ...value, expired: true, seen: true }
                    : delta === 'seen'
                      ? { ...value, seen: true }
                      : value;
            });
    }, [rawRows, revision, deltas]);
    return { rows, deltaCount: deltas.size };
}
