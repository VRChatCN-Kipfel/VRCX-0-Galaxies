import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
    queryPendingNotifications,
    type NotificationCursor,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { canIgnoreNotificationLocally } from '@/shared/utils/notificationLifecycle';
import { isNotificationExpired } from '@/shared/utils/notificationSeen';
import { useRuntimeStore } from '@/state/runtimeStore';
import {
    captureNotificationScope,
    subscribeNotificationRowMutations
} from '@/state/vrcNotificationStore';

import { useNotificationHistoryOverlay } from './useNotificationHistoryOverlay';

export const PENDING_PAGE_SIZE = 50;
export const PENDING_MAX_PAGES = 5;
const EMPTY_REVISION: NotificationRow[] = [];
type Response = Awaited<ReturnType<typeof queryPendingNotifications>>;
type Page = {
    before?: NotificationCursor;
    after?: NotificationCursor;
    response: Response;
};
type PendingWindow = {
    scopeKey: string;
    pages: Page[];
    hasNewer: boolean;
    status: 'loading' | 'ready' | 'error';
    totalCount: number;
    queriedAt: string;
};
type Operation = 'latest' | 'older' | 'newer';

/** Full-library pending query, independent of store counts and history pages. */
export function usePendingNotifications(
    userId: string | undefined,
    enabled: boolean
) {
    const endpoint = useRuntimeStore((state) => state.auth.currentUserEndpoint);
    const scopeKey = JSON.stringify([userId, endpoint, enabled]);
    const active = useRef({ scopeKey, epoch: 0 });
    if (active.current.scopeKey !== scopeKey)
        active.current = { scopeKey, epoch: active.current.epoch + 1 };
    const epoch = active.current.epoch;
    const [value, setValue] = useState<PendingWindow | null>(null);
    const state = useRef<PendingWindow | null>(null);
    const generation = useRef(0);
    const busy = useRef(false);
    const failed = useRef<Operation>('latest');
    const publish = useCallback((next: PendingWindow | null) => {
        state.current = next;
        setValue(next);
    }, []);
    const run = useCallback(
        async (operation: Operation) => {
            if (
                !enabled ||
                !userId ||
                active.current.scopeKey !== scopeKey ||
                active.current.epoch !== epoch
            )
                return;
            const current = state.current;
            if (
                operation !== 'latest' &&
                (busy.current ||
                    current?.scopeKey !== scopeKey ||
                    !current.pages.length)
            )
                return;
            if (
                operation === 'older' &&
                !current?.pages.at(-1)?.response.hasMore
            )
                return;
            if (operation === 'newer' && !current?.hasNewer) return;
            const ticket =
                operation === 'latest'
                    ? ++generation.current
                    : generation.current;
            const valid = () =>
                ticket === generation.current &&
                active.current.scopeKey === scopeKey &&
                active.current.epoch === epoch;
            busy.current = true;
            failed.current = operation;
            publish(
                operation === 'latest'
                    ? {
                          scopeKey,
                          pages: [],
                          hasNewer: false,
                          status: 'loading',
                          totalCount: 0,
                          queriedAt: ''
                      }
                    : { ...current!, status: 'loading' }
            );
            const before =
                operation === 'older'
                    ? (current!.pages.at(-1)!.response.nextCursor ?? undefined)
                    : undefined;
            const first = current?.pages[0]?.response.rows[0];
            const after =
                operation === 'newer' && first && typeof first.id === 'string'
                    ? {
                          id: first.id,
                          createdAt: String(
                              first.cursorCreatedAt ?? first.createdAt ?? ''
                          )
                      }
                    : undefined;
            try {
                if (operation === 'older' && !before)
                    throw new Error('Missing pending cursor');
                const response = await queryPendingNotifications({
                    userId,
                    limit: PENDING_PAGE_SIZE,
                    ...(before ? { before } : {}),
                    ...(after ? { after } : {})
                });
                if (!valid()) return;
                if (
                    response.rows.length > PENDING_PAGE_SIZE ||
                    (response.hasMore &&
                        (!response.nextCursor ||
                            (before?.id === response.nextCursor.id &&
                                before.createdAt ===
                                    response.nextCursor.createdAt)))
                )
                    throw new Error('Pending cursor did not advance');
                if (
                    operation === 'newer' &&
                    (!after?.createdAt || response.rows[0]?.id === after.id)
                )
                    throw new Error('Pending newer cursor did not advance');
                const page = { before, after, response };
                let pages: Page[];
                let hasNewer = current?.hasNewer ?? false;
                if (operation === 'latest') {
                    pages = [page];
                    hasNewer = false;
                } else if (operation === 'older') {
                    pages = response.rows.length
                        ? [...current!.pages, page]
                        : current!.pages.map((old, index) =>
                              index === current!.pages.length - 1
                                  ? {
                                        ...old,
                                        response: {
                                            ...old.response,
                                            hasMore: false
                                        }
                                    }
                                  : old
                          );
                    if (pages.length > PENDING_MAX_PAGES) {
                        hasNewer = true;
                        pages = pages.slice(-PENDING_MAX_PAGES);
                    }
                } else {
                    hasNewer = response.hasMore;
                    pages = response.rows.length
                        ? [
                              {
                                  ...page,
                                  response: {
                                      ...response,
                                      hasMore: true,
                                      nextCursor: {
                                          id: String(response.rows.at(-1)!.id),
                                          createdAt: String(
                                              response.rows.at(-1)!
                                                  .cursorCreatedAt ??
                                                  response.rows.at(-1)!
                                                      .createdAt
                                          )
                                      }
                                  }
                              },
                              ...current!.pages
                          ].slice(0, PENDING_MAX_PAGES)
                        : current!.pages;
                }
                publish({
                    scopeKey,
                    pages,
                    hasNewer,
                    status: 'ready',
                    totalCount: response.totalCount,
                    queriedAt: response.queriedAt
                });
            } catch {
                if (valid()) publish({ ...state.current!, status: 'error' });
            } finally {
                if (valid()) busy.current = false;
            }
        },
        [enabled, userId, scopeKey, epoch, publish]
    );
    const invalidate = useCallback(() => {
        ++generation.current;
        busy.current = false;
    }, []);
    useEffect(() => {
        invalidate();
        publish(null);
        if (enabled && userId) void run('latest');
        return invalidate;
    }, [enabled, userId, scopeKey, epoch, run, publish, invalidate]);

    // Successful row mutations update the overlay immediately. One deferred bounded
    // query refreshes only the authoritative count, never app badges or the history.
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let countTicket = 0;
        const unsubscribe = subscribeNotificationRowMutations((mutation) => {
            const scope = captureNotificationScope();
            if (
                !enabled ||
                !userId ||
                mutation.scope.currentUserId !== userId ||
                mutation.scope.currentUserEndpoint !== String(endpoint ?? '') ||
                scope?.generation !== mutation.scope.generation
            )
                return;
            ++countTicket;
            if (timer) clearTimeout(timer);
            const ticket = countTicket;
            timer = setTimeout(() => {
                const snapshot = state.current;
                if (snapshot?.scopeKey !== scopeKey || !snapshot.pages.length)
                    return;
                const requestGeneration = generation.current;
                const page = snapshot.pages.at(-1)!;
                void queryPendingNotifications({
                    userId,
                    limit: PENDING_PAGE_SIZE,
                    ...(page.before ? { before: page.before } : {}),
                    ...(page.after ? { after: page.after } : {})
                }).then(
                    (response) => {
                        const currentScope = captureNotificationScope();
                        if (
                            ticket !== countTicket ||
                            requestGeneration !== generation.current ||
                            active.current.scopeKey !== scopeKey ||
                            active.current.epoch !== epoch ||
                            currentScope?.generation !==
                                mutation.scope.generation ||
                            currentScope.currentUserId !== userId ||
                            currentScope.currentUserEndpoint !==
                                String(endpoint ?? '') ||
                            state.current?.scopeKey !== scopeKey
                        )
                            return;
                        publish({
                            ...state.current,
                            totalCount: response.totalCount,
                            queriedAt: response.queriedAt
                        });
                    },
                    () => {
                        /* Keep the last confirmed count on refresh failure. */
                    }
                );
            }, 150);
        });
        return () => {
            ++countTicket;
            if (timer) clearTimeout(timer);
            unsubscribe();
        };
    }, [enabled, userId, endpoint, scopeKey, epoch, publish]);

    const visible = value?.scopeKey === scopeKey ? value : null;
    const rawRows = useMemo(
        () => [
            ...new Map(
                (visible?.pages ?? [])
                    .flatMap((page) => page.response.rows)
                    .map((row) => [row.id, row])
            ).values()
        ],
        [visible?.pages]
    );
    // No store revision merge: only confirmed mutations may remove pending rows.
    const overlay = useNotificationHistoryOverlay(
        userId,
        enabled,
        rawRows,
        EMPTY_REVISION,
        'pending'
    );
    const rows = useMemo(
        () =>
            overlay.rows.filter(
                (row) =>
                    !isNotificationExpired(row) &&
                    (row.seen !== true ||
                        canIgnoreNotificationLocally(row.type))
            ),
        [overlay.rows]
    );
    return {
        rows,
        totalCount: visible?.totalCount ?? 0,
        queriedAt: visible?.queriedAt ?? '',
        status: visible?.status ?? (enabled && userId ? 'loading' : 'ready'),
        hasMore: visible?.pages.at(-1)?.response.hasMore ?? false,
        hasNewer: visible?.hasNewer ?? false,
        pageCount: visible?.pages.length ?? 0,
        deltaCount: overlay.deltaCount,
        loadOlder: useCallback(() => run('older'), [run]),
        loadNewer: useCallback(() => run('newer'), [run]),
        reloadLatest: useCallback(() => run('latest'), [run]),
        retry: useCallback(() => run(failed.current), [run])
    };
}
