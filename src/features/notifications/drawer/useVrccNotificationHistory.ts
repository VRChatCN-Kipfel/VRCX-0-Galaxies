import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore
} from 'react';

import {
    queryVrccNotifications,
    type NotificationListCursor,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { subscribeNotificationHistoryReconcile } from '@/services/notificationHistoryReconcileService';
import {
    getNotificationScopeGeneration,
    subscribeNotificationScope
} from '@/services/vrcNotificationService';
import { captureNotificationScope } from '@/services/vrcNotificationService';
import { useRuntimeStore } from '@/state/runtimeStore';

import { useNotificationHistoryOverlay } from './useNotificationHistoryOverlay';
import {
    getVrccNotificationQueryFilter,
    type VrccNotificationFilter
} from './vrccNotificationFilters';

export const VRCC_HISTORY_PAGE_SIZE = 50;
export const VRCC_HISTORY_MAX_PAGES = 5;
type PageQuery = Parameters<typeof queryVrccNotifications>[0];
type Page = { rows: NotificationRow[]; done: boolean; request: PageQuery };
type History = {
    scopeKey: string;
    epoch: number;
    owner: string;
    query: string;
    pages: Page[];
    status: 'loading' | 'ready' | 'error';
    hasNewer: boolean;
    hasNewLatest: boolean;
};
type Operation = 'latest' | 'older' | 'newer';
function rowCursor(
    row: NotificationRow | undefined
): NotificationListCursor | undefined {
    if (!row || typeof row.id !== 'string' || !row.id) return undefined;
    // New backends provide the legal millisecond-key cursor separately from display text.
    const createdAt =
        typeof row.cursorCreatedAt === 'string' && row.cursorCreatedAt
            ? row.cursorCreatedAt
            : row.createdAt;
    if (typeof createdAt !== 'string' || !createdAt) return undefined;
    return { createdAt, id: row.id };
}
function sameCursor(
    a: NotificationListCursor | undefined,
    b: NotificationListCursor | undefined
) {
    return a?.id === b?.id && a?.createdAt === b?.createdAt;
}
/** 最多保存五个原始查询页。丢页只释放内存，不修改数据库；after查询恢复紧邻的新页。 */
export function useVrccNotificationHistory(
    userId: string | undefined,
    enabled: boolean,
    revision: readonly NotificationRow[],
    query = '',
    filter: VrccNotificationFilter = 'all',
    queryRows: typeof queryVrccNotifications = queryVrccNotifications
) {
    const scopeGeneration = useSyncExternalStore(
        subscribeNotificationScope,
        getNotificationScopeGeneration
    );
    const [history, setHistory] = useState<History | null>(null);
    const endpoint = useRuntimeStore((value) => value.auth.currentUserEndpoint);
    const state = useRef<History | null>(null);
    const kindFilter = useMemo(
        () => getVrccNotificationQueryFilter(filter),
        [filter]
    );
    const scopeKey = JSON.stringify([
        userId,
        enabled,
        query,
        kindFilter,
        endpoint,
        scopeGeneration
    ]);
    const [identity, setIdentity] = useState({ scopeKey, epoch: 0 });
    if (identity.scopeKey !== scopeKey)
        setIdentity({ scopeKey, epoch: identity.epoch + 1 });
    const epoch = identity.epoch;
    const active = useRef({
        userId,
        enabled,
        query,
        endpoint,
        epoch
    });
    useLayoutEffect(() => {
        active.current = {
            userId,
            enabled,
            query,
            endpoint,
            epoch
        };
    }, [userId, enabled, query, endpoint, scopeGeneration, epoch]);
    const generation = useRef(0);
    const pending = useRef(false);
    const latest = useRef<NotificationListCursor | undefined>(undefined);
    const probe = useRef(0);
    const failedOperation = useRef<Operation>('latest');
    const publish = useCallback((value: History | null) => {
        state.current = value;
        setHistory(value);
    }, []);
    const revisionRef = useRef(revision);
    useLayoutEffect(() => {
        revisionRef.current = revision;
    }, [revision]);
    const checkLatest = useCallback(() => {
        if (
            !enabled ||
            !userId ||
            state.current?.owner !== userId ||
            state.current.scopeKey !== scopeKey ||
            !state.current.pages.length
        )
            return;
        const current = generation.current;
        const ticket = ++probe.current;
        void queryRows({
            userId,
            ...(query ? { search: query } : {}),
            ...kindFilter,
            limit: 1
        }).then(
            (rows) => {
                if (
                    current !== generation.current ||
                    ticket !== probe.current ||
                    rows.length > 1 ||
                    active.current.userId !== userId ||
                    active.current.epoch !== epoch ||
                    !active.current.enabled
                )
                    return;
                const snapshot = state.current!;
                // A later recent response can classify a row already in the window.
                // Notify the reader without changing the filtered page or its cursor.
                const storedKinds = new Map(
                    snapshot.pages.flatMap((page) =>
                        page.rows.map((row) => [row.id, row.eventKind] as const)
                    )
                );
                const kindChanged = revisionRef.current.some(
                    (row) =>
                        row.eventKind &&
                        storedKinds.has(row.id) &&
                        storedKinds.get(row.id) !== row.eventKind
                );
                publish({
                    ...snapshot,
                    hasNewLatest:
                        kindChanged ||
                        !sameCursor(rowCursor(rows[0]), latest.current)
                });
            },
            () => {
                /* 探测失败保留当前提示，下一revision再次探测。 */
            }
        );
    }, [
        enabled,
        userId,
        query,
        kindFilter,
        scopeKey,
        epoch,
        publish,
        queryRows
    ]);
    const run = useCallback(
        async (operation: Operation) => {
            const initialRevision = revisionRef.current;
            if (
                !userId ||
                !enabled ||
                active.current.userId !== userId ||
                active.current.epoch !== epoch ||
                !active.current.enabled
            )
                return;
            const value = state.current;
            if (
                operation !== 'latest' &&
                (pending.current ||
                    value?.owner !== userId ||
                    value.scopeKey !== scopeKey ||
                    !value.pages.length)
            )
                return;
            if (operation === 'older' && value?.pages.at(-1)?.done) return;
            if (operation === 'newer' && !value?.hasNewer) return;
            const current =
                operation === 'latest'
                    ? ++generation.current
                    : generation.current;
            if (operation === 'latest') ++probe.current;
            pending.current = true;
            failedOperation.current = operation;
            publish(
                operation === 'latest'
                    ? {
                          scopeKey,
                          epoch,
                          owner: userId,
                          query,
                          pages: [],
                          status: 'loading',
                          hasNewer: false,
                          hasNewLatest: false
                      }
                    : { ...value!, status: 'loading' }
            );
            const valid = () =>
                current === generation.current &&
                active.current.userId === userId &&
                active.current.epoch === epoch &&
                active.current.enabled;
            try {
                let rows: NotificationRow[];
                let request: PageQuery;
                let hasNewer = value?.hasNewer ?? false;
                if (operation === 'newer') {
                    const anchor = rowCursor(value!.pages[0].rows[0]);
                    if (!anchor) throw new Error('Invalid history anchor');
                    request = {
                        userId,
                        ...(query ? { search: query } : {}),
                        ...kindFilter,
                        after: anchor,
                        limit: VRCC_HISTORY_PAGE_SIZE
                    };
                    rows = await queryRows(request);
                    if (!valid()) return;
                    if (rows.length && sameCursor(rowCursor(rows[0]), anchor))
                        throw new Error('History cursor did not advance');
                    // 整页只能说明可能还有更新页；下一次空页会可靠收敛。
                    hasNewer = rows.length === VRCC_HISTORY_PAGE_SIZE;
                } else {
                    const before =
                        operation === 'older'
                            ? rowCursor(value!.pages.at(-1)?.rows.at(-1))
                            : undefined;
                    if (operation === 'older' && !before)
                        throw new Error('Invalid history cursor');
                    request = {
                        userId,
                        ...(query ? { search: query } : {}),
                        ...kindFilter,
                        before,
                        limit: VRCC_HISTORY_PAGE_SIZE
                    };
                    rows = await queryRows(request);
                    if (!valid()) return;
                    if (
                        operation === 'older' &&
                        rows.length &&
                        sameCursor(rowCursor(rows.at(-1)), before)
                    )
                        throw new Error('History cursor did not advance');
                }
                if (!valid()) return;
                if (rows.length > VRCC_HISTORY_PAGE_SIZE)
                    throw new Error('History query exceeded page size');
                const page = {
                    request,
                    rows,
                    done: rows.length < VRCC_HISTORY_PAGE_SIZE
                };
                let pages: Page[];
                if (operation === 'latest') {
                    pages = [page];
                    latest.current = rowCursor(rows[0]);
                    hasNewer = false;
                } else if (operation === 'older') {
                    pages = rows.length
                        ? [...value!.pages, page]
                        : value!.pages.map((p, i) =>
                              i === value!.pages.length - 1
                                  ? { ...p, done: true }
                                  : p
                          );
                    if (pages.length > VRCC_HISTORY_MAX_PAGES) {
                        pages = pages.slice(-VRCC_HISTORY_MAX_PAGES);
                        hasNewer = true;
                    }
                } else {
                    // 新页在窗口上方，不代表数据库历史的末尾。
                    pages = rows.length
                        ? [
                              { rows, request, done: false },
                              ...value!.pages
                          ].slice(0, VRCC_HISTORY_MAX_PAGES)
                        : value!.pages;
                }
                publish({
                    scopeKey,
                    epoch,
                    owner: userId,
                    query,
                    pages,
                    status: 'ready',
                    hasNewer,
                    hasNewLatest:
                        operation === 'latest'
                            ? false
                            : (state.current?.hasNewLatest ?? false)
                });
                if (
                    operation === 'latest' &&
                    initialRevision !== revisionRef.current
                )
                    checkLatest();
            } catch {
                if (valid()) publish({ ...state.current!, status: 'error' });
            } finally {
                if (valid()) pending.current = false;
            }
        },
        [
            enabled,
            userId,
            query,
            kindFilter,
            scopeKey,
            epoch,
            publish,
            checkLatest,
            queryRows
        ]
    );
    const reconciliation = useRef(0);
    useEffect(
        () =>
            subscribeNotificationHistoryReconcile((event) => {
                const snapshot = state.current;
                const scope = captureNotificationScope();
                if (
                    !enabled ||
                    queryRows !== queryVrccNotifications ||
                    !scope ||
                    event.scope.currentUserId !== userId ||
                    event.scope.currentUserEndpoint !==
                        String(endpoint ?? '') ||
                    event.scope.generation !== scope.generation ||
                    snapshot?.scopeKey !== scopeKey ||
                    !snapshot.pages.length
                )
                    return;
                const ticket = ++reconciliation.current;
                const currentGeneration = generation.current;
                const currentEpoch = active.current.epoch;
                void Promise.all(
                    snapshot.pages.map((page) => queryRows(page.request))
                ).then(
                    (responses) => {
                        const currentScope = captureNotificationScope();
                        if (
                            ticket !== reconciliation.current ||
                            currentGeneration !== generation.current ||
                            currentEpoch !== active.current.epoch ||
                            !active.current.enabled ||
                            responses.some(
                                (rows) => rows.length > VRCC_HISTORY_PAGE_SIZE
                            ) ||
                            currentScope?.generation !==
                                event.scope.generation ||
                            currentScope.currentUserId !==
                                event.scope.currentUserId ||
                            currentScope.currentUserEndpoint !==
                                event.scope.currentUserEndpoint
                        )
                            return;
                        const persisted = new Map(
                            responses.flat().map((row) => [row.id, row])
                        );
                        const value = state.current;
                        if (!value) return;
                        publish({
                            ...value,
                            pages: value.pages.map((page) => ({
                                ...page,
                                rows: page.rows.map((row) => {
                                    const updated = persisted.get(row.id);
                                    return updated
                                        ? {
                                              ...row,
                                              seen: updated.seen,
                                              expired: updated.expired,
                                              expiresAt: updated.expiresAt
                                          }
                                        : row;
                                })
                            }))
                        });
                    },
                    () => {
                        /* Preserve browsed rows when the bounded reconcile read fails. */
                    }
                );
            }),
        [enabled, endpoint, userId, scopeKey, queryRows, publish]
    );

    const reloadLatest = useCallback(() => run('latest'), [run]);
    const loadOlder = useCallback(() => run('older'), [run]);
    const loadNewer = useCallback(() => run('newer'), [run]);
    const retry = useCallback(() => run(failedOperation.current), [run]);
    const invalidate = useCallback(() => {
        ++generation.current;
        ++probe.current;
    }, []);
    useEffect(() => {
        void reloadLatest();
        if (!enabled || !userId) {
            ++generation.current;
            pending.current = false;
            publish(null);
        }
        return invalidate;
    }, [userId, enabled, reloadLatest, publish, invalidate]);
    // revision只探测最新首行，不替换已浏览的窗口，也不拿store里的有限行冒充DB历史。
    useEffect(() => {
        checkLatest();
    }, [revision, checkLatest]);
    const visible =
        enabled &&
        history &&
        history.owner === userId &&
        history.query === query &&
        history.scopeKey === scopeKey &&
        history.epoch === epoch
            ? history
            : null;
    const visiblePages = visible?.pages;
    const visibleRows = useMemo(
        () =>
            visiblePages
                ? [
                      ...new Map(
                          visiblePages
                              .flatMap((page) => page.rows)
                              .map((row) => [row.id, row])
                      ).values()
                  ]
                : [],
        [visiblePages]
    );
    const overlay = useNotificationHistoryOverlay(
        userId,
        enabled,
        visibleRows,
        revision,
        scopeKey
    );
    return {
        ...overlay,
        rawOldestId: visibleRows.at(-1)?.id,
        status: visible?.status ?? 'loading',
        done: visible?.pages.at(-1)?.done ?? false,
        hasNewer: visible?.hasNewer ?? false,
        hasNewLatest: visible?.hasNewLatest ?? false,
        loadOlder,
        loadNewer,
        reloadLatest,
        retry
    };
}
