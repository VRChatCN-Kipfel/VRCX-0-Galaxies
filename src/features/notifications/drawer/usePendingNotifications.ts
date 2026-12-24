import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore
} from 'react';

import { useMinuteNowMs } from '@/lib/useMinuteNowMs';
import {
    queryPendingNotifications,
    type NotificationListCursor,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import {
    getNotificationScopeGeneration,
    subscribeNotificationScope
} from '@/services/vrcNotificationService';
import {
    captureNotificationScope,
    subscribeNotificationRowMutations
} from '@/services/vrcNotificationService';
import { isInviteNotificationType } from '@/shared/utils/notificationLifecycle';
import { isNotificationExpired } from '@/shared/utils/notificationSeen';
import { useRuntimeStore } from '@/state/runtimeStore';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { useNotificationHistoryOverlay } from './useNotificationHistoryOverlay';

export const PENDING_PAGE_SIZE = 50;
export const PENDING_MAX_PAGES = 5;
const EMPTY_REVISION: NotificationRow[] = [];
type Response = Awaited<ReturnType<typeof queryPendingNotifications>>;
type Page = {
    before?: NotificationListCursor;
    after?: NotificationListCursor;
    response: Response;
};
type PendingWindow = {
    scopeKey: string;
    epoch: number;
    pages: Page[];
    hasNewer: boolean;
    hasNewLatest: boolean;
    status: 'loading' | 'ready' | 'error';
    totalCount: number;
    queriedAt: string;
};
type Operation = 'latest' | 'older' | 'newer';
type PendingMetadata = Pick<PendingWindow, 'totalCount' | 'queriedAt'>;
// One confirmed metadata slot survives drawer unmounts, never an entity/page cache.
let confirmedMetadata: { scopeKey: string; data: PendingMetadata } | null =
    null;
const metadataScopeKey = (userId: string | undefined) =>
    JSON.stringify([
        userId,
        useRuntimeStore.getState().auth.currentUserId,
        useRuntimeStore.getState().auth.currentUserEndpoint,
        captureNotificationScope()?.generation ?? -1
    ]);
let observedScope = metadataScopeKey(undefined);
let observedScopeEpoch = 0;
const scopeListeners = new Set<() => void>();
const subscribeScopeEpoch = (listener: () => void) => {
    scopeListeners.add(listener);
    return () => {
        scopeListeners.delete(listener);
    };
};
const getScopeEpoch = () => observedScopeEpoch;
const clearChangedScope = () => {
    const next = metadataScopeKey(undefined);
    if (next !== observedScope) {
        observedScope = next;
        ++observedScopeEpoch;
        confirmedMetadata = null;
        for (const listener of scopeListeners) listener();
    }
};
// Observe identity changes even while the drawer is unmounted (including ABA).
const unsubscribeRuntimeScope = useRuntimeStore.subscribe(clearChangedScope);
const unsubscribeNotificationScope =
    subscribeNotificationScope(clearChangedScope);
import.meta.hot?.dispose(() => {
    unsubscribeRuntimeScope();
    unsubscribeNotificationScope();
    // Also invalidate outstanding reads from the replaced module instance.
    ++observedScopeEpoch;
    confirmedMetadata = null;
    scopeListeners.clear();
});

function isPendingExpiredAt(row: NotificationRow, nowMs: number) {
    if (row.$isExpired === true || row.expired === true) return true;
    const expiresAt = Date.parse(String(row.expiresAt ?? ''));
    if (Number.isFinite(expiresAt)) return expiresAt <= nowMs;
    return isNotificationExpired(row);
}

/** Full-library pending query, independent of store counts and history pages. */
export function usePendingNotifications(
    userId: string | undefined,
    enabled: boolean
) {
    const endpoint = useRuntimeStore((state) => state.auth.currentUserEndpoint);
    const authUserId = useRuntimeStore((state) => state.auth.currentUserId);
    const scopeGeneration = useSyncExternalStore(
        subscribeNotificationScope,
        getNotificationScopeGeneration
    );
    const runtimeScopeEpoch = useSyncExternalStore(
        subscribeScopeEpoch,
        getScopeEpoch
    );
    const metadataKey = JSON.stringify([
        userId,
        authUserId,
        endpoint,
        scopeGeneration,
        runtimeScopeEpoch
    ]);
    const scopeKey = JSON.stringify([metadataKey, enabled]);
    const [identity, setIdentity] = useState({ scopeKey, epoch: 0 });
    if (identity.scopeKey !== scopeKey) {
        setIdentity({ scopeKey, epoch: identity.epoch + 1 });
    }
    const epoch = identity.epoch;
    const active = useRef(identity);
    useLayoutEffect(() => {
        active.current = identity;
    }, [identity]);
    const [value, setValue] = useState<PendingWindow | null>(null);
    const state = useRef<PendingWindow | null>(null);
    const generation = useRef(0);
    const busy = useRef(false);
    const latestIds = useRef(new Set<NotificationRow['id']>());
    const latestAnchor = useRef<NotificationRow | undefined>(undefined);
    const drainRefresh = useRef<(() => void) | undefined>(undefined);
    const minuteRefresh = useRef<(() => void) | undefined>(undefined);
    const nowMs = useMinuteNowMs();
    const minute = Math.floor(nowMs / 60_000);
    const previousMinute = useRef(minute);
    const failed = useRef<Operation>('latest');
    const publish = useCallback(
        (next: PendingWindow | null) => {
            state.current = next;
            setValue(next);
            if (next?.status === 'ready')
                confirmedMetadata = {
                    scopeKey: metadataKey,
                    data: {
                        totalCount: next.totalCount,
                        queriedAt: next.queriedAt
                    }
                };
        },
        [metadataKey]
    );
    const run = useCallback(
        async (operation: Operation) => {
            if (
                !enabled ||
                !userId ||
                active.current.scopeKey !== scopeKey ||
                active.current.epoch !== epoch ||
                observedScopeEpoch !== runtimeScopeEpoch
            )
                return;
            const current = state.current;
            if (
                operation !== 'latest' &&
                (busy.current ||
                    current?.scopeKey !== scopeKey ||
                    current.epoch !== epoch ||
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
                active.current.epoch === epoch &&
                observedScopeEpoch === runtimeScopeEpoch;
            busy.current = true;
            failed.current = operation;
            publish(
                operation === 'latest'
                    ? {
                          scopeKey,
                          epoch,
                          pages: [],
                          hasNewer: false,
                          hasNewLatest: false,
                          status: 'loading',
                          totalCount:
                              confirmedMetadata?.scopeKey === metadataKey
                                  ? confirmedMetadata.data.totalCount
                                  : 0,
                          queriedAt:
                              confirmedMetadata?.scopeKey === metadataKey
                                  ? confirmedMetadata.data.queriedAt
                                  : ''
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
                    latestIds.current = new Set(
                        response.rows.map((row) => row.id)
                    );
                    latestAnchor.current = response.rows[0];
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
                    epoch,
                    pages,
                    hasNewer,
                    hasNewLatest:
                        operation === 'latest'
                            ? false
                            : (current?.hasNewLatest ?? false),
                    status: 'ready',
                    totalCount: response.totalCount,
                    queriedAt: response.queriedAt
                });
            } catch {
                if (valid()) publish({ ...state.current!, status: 'error' });
            } finally {
                if (valid()) {
                    busy.current = false;
                    drainRefresh.current?.();
                }
            }
        },
        [
            enabled,
            userId,
            scopeKey,
            epoch,
            metadataKey,
            runtimeScopeEpoch,
            publish
        ]
    );
    const invalidate = useCallback(() => {
        ++generation.current;
        busy.current = false;
    }, []);
    useEffect(() => {
        invalidate();
        if (
            !enabled ||
            !userId ||
            (state.current &&
                (state.current.scopeKey !== scopeKey ||
                    state.current.epoch !== epoch)) ||
            confirmedMetadata?.scopeKey !== metadataKey
        )
            confirmedMetadata = null;
        publish(null);
        if (enabled && userId) void run('latest');
        return invalidate;
    }, [
        enabled,
        userId,
        scopeKey,
        epoch,
        metadataKey,
        run,
        publish,
        invalidate
    ]);

    // Store rows are a read-only revision signal, never a source of pending entities.
    // Stable subscriptions coalesce arrivals and confirmed mutations into one query.
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let refreshTicket = 0;
        let dirty = false;
        let latestDirty = false;
        let refreshing = false;
        let disposed = false;
        const inScope = () => {
            const scope = captureNotificationScope();
            return enabled &&
                userId &&
                scope?.currentUserId === userId &&
                scope.currentUserEndpoint === String(endpoint ?? '')
                ? scope
                : null;
        };
        const refresh = () => {
            timer = undefined;
            if (disposed || !dirty || refreshing || busy.current) return;
            const scope = inScope();
            const snapshot = state.current;
            if (
                !scope ||
                snapshot?.scopeKey !== scopeKey ||
                !snapshot.pages.length
            )
                return;
            const checkLatest = latestDirty;
            dirty = false;
            latestDirty = false;
            refreshing = true;
            const ticket = refreshTicket;
            const requestGeneration = generation.current;
            const requestPages = snapshot.pages;
            const page = snapshot.pages.at(-1)!;
            void queryPendingNotifications({
                userId,
                limit: PENDING_PAGE_SIZE,
                ...(!checkLatest && page.before ? { before: page.before } : {}),
                ...(!checkLatest && page.after ? { after: page.after } : {})
            })
                .then(
                    (response) => {
                        const currentScope = inScope();
                        const current = state.current;
                        if (ticket !== refreshTicket) {
                            // A minute tick must not downgrade an in-flight arrival check.
                            latestDirty ||= checkLatest;
                            return;
                        }
                        if (
                            disposed ||
                            requestGeneration !== generation.current ||
                            active.current.scopeKey !== scopeKey ||
                            active.current.epoch !== epoch ||
                            observedScopeEpoch !== runtimeScopeEpoch ||
                            currentScope?.generation !== scope.generation ||
                            current?.scopeKey !== scopeKey ||
                            response.rows.length > PENDING_PAGE_SIZE ||
                            (response.hasMore && !response.nextCursor)
                        )
                            return;
                        if (current.pages !== requestPages) {
                            dirty = true;
                            latestDirty ||= checkLatest;
                            return;
                        }
                        // Only genuinely new pending IDs replace the latest window.
                        // Seen/deleted mutations retain raw paging anchors via the overlay.
                        const first = response.rows[0];
                        const anchor = latestAnchor.current;
                        const time = (row: NotificationRow) =>
                            Date.parse(
                                String(
                                    row.cursorCreatedAt ?? row.createdAt ?? ''
                                )
                            );
                        const hasArrival = Boolean(
                            checkLatest &&
                            first &&
                            !latestIds.current.has(first.id) &&
                            (!anchor ||
                                time(first) > time(anchor) ||
                                (time(first) === time(anchor!) &&
                                    String(first.id) > String(anchor!.id)))
                        );
                        const atLatest =
                            !current.hasNewer &&
                            !current.pages[0]?.before &&
                            !current.pages[0]?.after;
                        if (hasArrival && atLatest) {
                            latestIds.current = new Set(
                                response.rows.map((row) => row.id)
                            );
                            latestAnchor.current = response.rows[0];
                            publish({
                                ...current,
                                pages: [{ response }],
                                hasNewer: false,
                                hasNewLatest: false,
                                totalCount: response.totalCount,
                                queriedAt: response.queriedAt
                            });
                        } else {
                            publish({
                                ...current,
                                hasNewLatest:
                                    current.hasNewLatest || hasArrival,
                                totalCount: response.totalCount,
                                queriedAt: response.queriedAt
                            });
                        }
                    },
                    () => {
                        /* Keep the last confirmed window/count on refresh failure. */
                    }
                )
                .finally(() => {
                    refreshing = false;
                    if (!disposed && dirty && !timer)
                        timer = setTimeout(refresh, 150);
                });
        };
        const schedule = (checkLatest = true) => {
            if (!inScope()) return;
            dirty = true;
            latestDirty ||= checkLatest;
            ++refreshTicket;
            if (timer) clearTimeout(timer);
            timer = setTimeout(refresh, 150);
        };
        minuteRefresh.current = () => schedule(false);
        drainRefresh.current = () => {
            if (dirty && !timer && !refreshing)
                timer = setTimeout(refresh, 150);
        };
        const unsubscribeRows = useVrcNotificationStore.subscribe(
            (next, previous) => {
                if (next.rows !== previous.rows) schedule();
            }
        );
        const unsubscribeMutations = subscribeNotificationRowMutations(
            (mutation) => {
                const scope = inScope();
                if (
                    scope &&
                    mutation.scope.generation === scope.generation &&
                    mutation.scope.currentUserId === userId &&
                    mutation.scope.currentUserEndpoint ===
                        String(endpoint ?? '')
                )
                    schedule();
            }
        );
        return () => {
            disposed = true;
            ++refreshTicket;
            if (timer) clearTimeout(timer);
            drainRefresh.current = undefined;
            minuteRefresh.current = undefined;
            unsubscribeRows();
            unsubscribeMutations();
        };
    }, [
        enabled,
        userId,
        endpoint,
        scopeKey,
        epoch,
        runtimeScopeEpoch,
        publish
    ]);

    useEffect(() => {
        if (previousMinute.current === minute) return;
        previousMinute.current = minute;
        // Refresh only authoritative metadata for the bounded current page.
        minuteRefresh.current?.();
    }, [minute]);

    const visible =
        value?.scopeKey === scopeKey && value.epoch === epoch ? value : null;
    const metadata =
        enabled && userId && confirmedMetadata?.scopeKey === metadataKey
            ? confirmedMetadata.data
            : null;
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
                    !isPendingExpiredAt(row, nowMs) &&
                    (row.seen !== true || isInviteNotificationType(row.type))
            ),
        [overlay.rows, nowMs]
    );
    return {
        rows,
        totalCount: visible?.totalCount ?? metadata?.totalCount ?? 0,
        queriedAt: visible?.queriedAt ?? metadata?.queriedAt ?? '',
        status: visible?.status ?? (enabled && userId ? 'loading' : 'ready'),
        hasMore: visible?.pages.at(-1)?.response.hasMore ?? false,
        hasNewer: visible?.hasNewer ?? false,
        hasNewLatest: visible?.hasNewLatest ?? false,
        pageCount: visible?.pages.length ?? 0,
        deltaCount: overlay.deltaCount,
        loadOlder: useCallback(() => run('older'), [run]),
        loadNewer: useCallback(() => run('newer'), [run]),
        reloadLatest: useCallback(() => run('latest'), [run]),
        retry: useCallback(() => run(failed.current), [run])
    };
}
