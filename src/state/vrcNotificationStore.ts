import { create } from 'zustand';

import {
    commands,
    type NotificationMarkSeenBatchItem,
    type NotificationMarkSeenItemResult
} from '@/platform/tauri/bindings';
import notificationPersistenceRepository from '@/repositories/notificationPersistenceRepository';
import type {
    NotificationResponse,
    NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import {
    expireNotificationLocally,
    sendNotificationButtonResponse
} from '@/services/notificationActionService';
import {
    getNotificationCategory,
    getNotificationTs
} from '@/shared/utils/notificationCategory';
import { canIgnoreNotificationLocally } from '@/shared/utils/notificationLifecycle';
import { getDismissResponse } from '@/shared/utils/notificationResponse';
import {
    isNotificationExpired,
    isUnseenNotification,
    RECENT_WINDOW_MS,
    shouldMarkSeenRemotely
} from '@/shared/utils/notificationSeen';
import { isRecord } from '@/shared/utils/record';
import { isVrccNotification } from '@/shared/utils/vrccNotification';
import { useRuntimeStore } from '@/state/runtimeStore';
import { useShellStore } from '@/state/shellStore';

const pendingSeenIds = new Set<string>();
let notificationScopeGeneration = 0;
let notificationRowsRevision = 0;

import type { LoadStatus } from '@/domain/shared/types';

export type { LoadStatus };
type NotificationCategoryKey = 'friend' | 'group' | 'other';
type NotificationPatch = Partial<{
    displayName: string;
    senderDisplayName: string;
    senderUsername: string;
    worldName: string;
    displayLocation: string;
}>;
export type NotificationBucket = {
    unseen: NotificationRow[];
    recent: NotificationRow[];
};
type NotificationStateSnapshot = {
    rows: NotificationRow[];
    categories: NotificationCategories;
    unseenCount: number;
    /**
     * 其中属于站外来源（星遇同频）的未读数。
     *
     * 拆出来是为了分栏报数：`VRChat (n)` 要 `unseenCount - vrccUnseenCount`，
     * `VRCC (m)` 要它自己。`unseenCount` 仍然是**总数**（应用内角标用）。
     */
    vrccUnseenCount: number;
    pendingInviteCount: number;
    detail: string;
};
type NotificationDerivedState = Pick<
    NotificationStateSnapshot,
    'categories' | 'unseenCount' | 'vrccUnseenCount' | 'pendingInviteCount'
>;
const NOTIFICATION_ROWS_MAX_ENTRIES = 2000;
/** 「加载更早」每页几条。50 行大约一屏半，触底时刚好补得上。 */
const NOTIFICATION_HISTORY_PAGE_SIZE = 50;

const NOTIFICATION_DETAILS_PATCH_KEYS = [
    'worldName',
    'displayLocation'
] as const;
const NOTIFICATION_PATCH_KEYS = [
    'displayName',
    'senderDisplayName',
    'senderUsername',
    'worldName',
    'displayLocation'
] as const;

function normalizeNotificationId(value: string | null | undefined): string {
    return value?.trim() ?? '';
}

function normalizeNotificationIds(value: string | string[]): string[] {
    return (Array.isArray(value) ? value : [value])
        .map((entry) => normalizeNotificationId(entry))
        .filter(Boolean);
}

function nonEmptyNotificationPatch(
    fields: NotificationPatch
): NotificationPatch {
    const patch: NotificationPatch = {};
    for (const key of NOTIFICATION_PATCH_KEYS) {
        const value = fields[key];
        if (typeof value === 'string' && value.trim() !== '') {
            patch[key] = value;
        }
    }
    return patch;
}

function notificationDetailsPatch(
    patch: NotificationPatch
): Record<string, unknown> {
    const detailsPatch: Record<string, unknown> = {};
    for (const key of NOTIFICATION_DETAILS_PATCH_KEYS) {
        if (patch[key]) {
            detailsPatch[key] = patch[key];
        }
    }
    return detailsPatch;
}

export type NotificationCategories = Record<
    NotificationCategoryKey,
    NotificationBucket
>;
type RuntimeAuthSnapshot = {
    currentUserId?: string | null;
    currentUserEndpoint?: string;
};
export type NotificationOperationScope = {
    currentUserId: string;
    currentUserEndpoint: string;
    generation: number;
};
export type NotificationRowMutation = {
    scope: NotificationOperationScope;
    ids: string[];
    kind: 'seen' | 'expired' | 'deleted';
};
const notificationRowMutationListeners = new Set<
    (mutation: NotificationRowMutation) => void
>();
export function subscribeNotificationRowMutations(
    listener: (mutation: NotificationRowMutation) => void
) {
    notificationRowMutationListeners.add(listener);
    return () => {
        notificationRowMutationListeners.delete(listener);
    };
}
function publishNotificationRowMutation(
    kind: NotificationRowMutation['kind'],
    ids: string[],
    scope = captureNotificationScope()
) {
    if (!scope || !isCurrentNotificationScope(scope) || !ids.length) return;
    for (const listener of notificationRowMutationListeners)
        listener({ kind, ids, scope });
}

export type MarkAllSeenProgress = {
    total: number;
    done: number;
    activeId: string;
    queuedIds: string[];
};
export type MarkAllSeenRowState = 'queued' | 'active' | 'failed' | null;
export type MarkAllSeenResult = {
    failedCount: number;
};
/**
 * 「加载更早」的状态。
 *
 * - `idle`：还能继续翻；
 * - `loading`：这一页正在读；
 * - `done`：已经翻到底（库里没有更早的了），不再发请求。
 */
export type NotificationHistoryStatus = 'idle' | 'loading' | 'done';
export type NotificationCenterSource = 'vrchat' | 'vrcc';
export type NotificationMarkAllSource = NotificationCenterSource | 'all';
type VrcNotificationStore = {
    rows: NotificationRow[];
    categories: NotificationCategories;
    unseenCount: number;
    /** `unseenCount` 里属于星遇同频的那部分；分栏报数用。 */
    vrccUnseenCount: number;
    pendingInviteCount: number;
    isCenterOpen: boolean;
    centerSource: NotificationCenterSource;
    loadStatus: LoadStatus;
    historyStatus: NotificationHistoryStatus;
    detail: string;
    markAllSeenProgress: MarkAllSeenProgress | null;
    markAllSeenFailedIds: string[];
    loadForCurrentUser(): Promise<NotificationRow[]>;
    refreshForCurrentUser(): Promise<NotificationRow[]>;
    /**
     * @deprecated 抽屉使用独立有界history；此兼容入口只补到store容量上限。
     * 往前读一页更早的通知，接到 `rows` 尾巴上。
     *
     * 返回**新增**的条数（0 表示到底了或这一页全是重复的）。游标取当前最旧
     * 那一行的 `(created_at, id)`——首屏已经把全部未读都读进来了，所以不存在
     * 「比游标更早的未读」被漏掉的情况。
     */
    loadOlderForCurrentUser(): Promise<number>;
    setCenterOpen(isCenterOpen: boolean): void;
    setCenterSource(source: NotificationCenterSource): void;
    openCenter(source?: NotificationCenterSource): void;
    upsertNotification(notification: NotificationRow): void;
    patchNotification(id: string, fields: NotificationPatch): void;
    expireNotifications(ids: string | string[]): void;
    markNotificationsSeen(ids: string | string[], publish?: boolean): void;
    removeNotification(id: string, scope: NotificationOperationScope): void;
    markNotificationSeen(notification?: NotificationRow | null): Promise<void>;
    markAllSeen(source?: NotificationMarkAllSource): Promise<MarkAllSeenResult>;
    resetVrcNotificationState(): void;
};

function createEmptyCategories(): NotificationCategories {
    return {
        friend: { unseen: [], recent: [] },
        group: { unseen: [], recent: [] },
        other: { unseen: [], recent: [] }
    };
}

function buildNotificationDerivedState(
    rows: NotificationRow[]
): NotificationDerivedState {
    const categories = createEmptyCategories();
    const recentCutoff = Date.now() - RECENT_WINDOW_MS;
    let unseenCount = 0;
    let vrccUnseenCount = 0;
    let pendingInviteCount = 0;

    for (const notification of rows) {
        // 站外提醒不进 VRChat 的分类桶：它们在自己的来源分栏里渲染。
        // 但它仍然算应用内角标——「有几件事没看」这件事和来源无关。
        if (isVrccNotification(notification)) {
            if (isUnseenNotification(notification)) {
                unseenCount += 1;
                vrccUnseenCount += 1;
            }
            continue;
        }
        if (isPendingInvite(notification)) {
            pendingInviteCount += 1;
        }
        const category = getNotificationCategory(
            String(notification?.type || '')
        );
        const bucket = categories[category] || categories.other;
        if (isUnseenNotification(notification)) {
            bucket.unseen.push(notification);
            unseenCount += 1;
            continue;
        }
        if (
            !isNotificationExpired(notification) &&
            getNotificationTs(notification) > recentCutoff
        ) {
            bucket.recent.push(notification);
        }
    }

    return { categories, unseenCount, vrccUnseenCount, pendingInviteCount };
}

function notificationRowsCapacity(currentLength: number): number {
    return Math.max(NOTIFICATION_ROWS_MAX_ENTRIES, currentLength);
}

function sortRows(rows: NotificationRow[]): NotificationRow[] {
    return [...rows].sort((left, right) => {
        const leftTime = getNotificationTs(left);
        const rightTime = getNotificationTs(right);
        if (leftTime !== rightTime) {
            return rightTime - leftTime;
        }
        return String(right?.id || '').localeCompare(String(left?.id || ''));
    });
}

function createNotificationStateFromSortedRows(
    rows: NotificationRow[],
    detail = '',
    capacity = Number.POSITIVE_INFINITY
): NotificationStateSnapshot {
    const cappedRows = rows.length > capacity ? rows.slice(0, capacity) : rows;
    return {
        rows: cappedRows,
        ...buildNotificationDerivedState(cappedRows),
        detail
    };
}

function createNotificationState(
    rows: NotificationRow[],
    detail = '',
    capacity = Number.POSITIVE_INFINITY
): NotificationStateSnapshot {
    return createNotificationStateFromSortedRows(
        sortRows(rows),
        detail,
        capacity
    );
}

function mergeLoadedNotificationRows(
    loadedRows: NotificationRow[],
    currentRows: NotificationRow[]
): NotificationRow[] {
    const loadedRowsById = new Map<string, NotificationRow>();
    for (const row of loadedRows) {
        if (row.id) {
            loadedRowsById.set(row.id, row);
        }
    }
    const currentIds = new Set<string>();
    const mergedCurrentRows = currentRows.map((row) => {
        if (!row.id) {
            return row;
        }
        currentIds.add(row.id);
        return { ...loadedRowsById.get(row.id), ...row };
    });
    return [
        ...mergedCurrentRows,
        ...loadedRows.filter((row) => !row.id || !currentIds.has(row.id))
    ];
}

function getCurrentAuth(): RuntimeAuthSnapshot {
    return useRuntimeStore.getState().auth;
}

export function captureNotificationScope(): NotificationOperationScope | null {
    const auth = getCurrentAuth();
    const currentUserId = String(auth.currentUserId || '');
    if (!currentUserId) {
        return null;
    }
    return {
        currentUserId,
        currentUserEndpoint: String(auth.currentUserEndpoint || ''),
        generation: notificationScopeGeneration
    };
}

function isCurrentNotificationScope(
    scope: NotificationOperationScope
): boolean {
    const auth = getCurrentAuth();
    return (
        notificationScopeGeneration === scope.generation &&
        String(auth.currentUserId || '') === scope.currentUserId &&
        String(auth.currentUserEndpoint || '') === scope.currentUserEndpoint
    );
}

function getUnseenRows(rows: NotificationRow[]): NotificationRow[] {
    return rows.filter(isUnseenNotification);
}

function isPendingInvite(notification: NotificationRow): boolean {
    return (
        canIgnoreNotificationLocally(notification.type) &&
        !isNotificationExpired(notification)
    );
}

function notificationMarkSeenBatchItem(
    notification: NotificationRow
): NotificationMarkSeenBatchItem | null {
    const id = normalizeNotificationId(notification.id);
    const version = Number(notification.version) || 1;
    const remote = shouldMarkSeenRemotely(notification);
    if (!id || (!remote && version !== 2)) {
        return null;
    }
    return {
        id,
        version,
        location: remote ? 'remote' : 'local'
    };
}

function applyMarkSeenResults(
    rows: NotificationRow[],
    results: NotificationMarkSeenItemResult[]
): NotificationRow[] {
    const seenIds = new Set(
        results.flatMap((result) =>
            result.state === 'succeeded' && result.effect === 'seen'
                ? [result.id]
                : []
        )
    );
    if (!seenIds.size) {
        return rows;
    }
    return rows.map((row) =>
        row.id && seenIds.has(row.id) ? { ...row, seen: true } : row
    );
}

function applyPendingSeenRows(rows: NotificationRow[]): NotificationRow[] {
    if (!pendingSeenIds.size) {
        return rows;
    }
    return rows.map((row) =>
        row.id && pendingSeenIds.has(row.id)
            ? {
                  ...row,
                  seen: true
              }
            : row
    );
}

/**
 * 把未读数分两路发给外壳。
 *
 * `unseenCount` 里含站外提醒（星遇同频）：它们是**通知**，应用内该有角标，
 * 玩家点开通知中心也能看到。
 *
 * 但系统托盘/任务栏的图标红点语义是「有一件事在等你处理」，站外提醒读一眼
 * 就好、没有待办动作，挂上去会让图标常亮成一盏状态灯。所以喂给外壳的是
 * 另算的 `unseenActionCount`：只数真正需要动作的行。
 *
 * 两个数都从同一份 `rows` 现算，不做增量维护——增量维护在「标记已读」「过期」
 * 「批量忽略」等多条路径上都要同步，漏一处就会长期偏大。所以这个函数**不接受
 * 调用方递来的未读数**：那个数字用不上，留着只会让人以为「传多少就显示多少」。
 */
function syncShellUnseenCount(force = false) {
    const unseenActionCount = countUnseenActionRows(
        useVrcNotificationStore.getState().rows
    );
    useShellStore.getState().setVrcUnseenNotificationCount(unseenActionCount);
    if (force) {
        useShellStore.getState().updateTrayIconNotification(true);
    }
}

/** 只数「需要玩家处理」的未读行，站外提醒不算。 */
function countUnseenActionRows(rows: NotificationRow[]): number {
    let count = 0;
    for (const row of rows) {
        if (isVrccNotification(row)) continue;
        if (isUnseenNotification(row)) count += 1;
    }
    return count;
}

function withoutFailedIds(failedIds: string[], idSet: Set<string>): string[] {
    return failedIds.some((id) => idSet.has(id))
        ? failedIds.filter((id) => !idSet.has(id))
        : failedIds;
}

export function selectCanMarkAllSeen(
    state: Pick<
        VrcNotificationStore,
        'unseenCount' | 'pendingInviteCount' | 'markAllSeenProgress'
    >
): boolean {
    return (
        state.markAllSeenProgress === null &&
        (state.unseenCount > 0 || state.pendingInviteCount > 0)
    );
}

export function selectCanMarkAllSeenForSource(
    state: Pick<
        VrcNotificationStore,
        | 'unseenCount'
        | 'vrccUnseenCount'
        | 'pendingInviteCount'
        | 'markAllSeenProgress'
    >,
    source: NotificationMarkAllSource = 'all'
): boolean {
    if (source === 'all') return selectCanMarkAllSeen(state);
    if (state.markAllSeenProgress !== null) return false;
    return source === 'vrcc'
        ? state.vrccUnseenCount > 0
        : state.unseenCount > state.vrccUnseenCount ||
              state.pendingInviteCount > 0;
}

export function selectMarkAllSeenRowState(
    state: Pick<
        VrcNotificationStore,
        'markAllSeenProgress' | 'markAllSeenFailedIds'
    >,
    id: string | null | undefined
): MarkAllSeenRowState {
    if (!id) {
        return null;
    }
    const progress = state.markAllSeenProgress;
    if (progress?.activeId === id) {
        return 'active';
    }
    if (progress?.queuedIds.includes(id)) {
        return 'queued';
    }
    return state.markAllSeenFailedIds.includes(id) ? 'failed' : null;
}

export const useVrcNotificationStore = create<VrcNotificationStore>(
    (set, get) => ({
        rows: [],
        categories: createEmptyCategories(),
        unseenCount: 0,
        vrccUnseenCount: 0,
        pendingInviteCount: 0,
        isCenterOpen: false,
        centerSource: 'vrchat',
        loadStatus: 'idle',
        historyStatus: 'idle',
        detail: '',
        markAllSeenProgress: null,
        markAllSeenFailedIds: [],
        async loadForCurrentUser() {
            const scope = captureNotificationScope();
            if (!scope) {
                set({
                    rows: [],
                    categories: createEmptyCategories(),
                    unseenCount: 0,
                    vrccUnseenCount: 0,
                    pendingInviteCount: 0,
                    loadStatus: 'idle',
                    detail: 'No current user session is available.'
                });
                notificationRowsRevision += 1;
                syncShellUnseenCount(true);
                return [];
            }

            set({ loadStatus: 'running', detail: '' });
            const rowsRevision = notificationRowsRevision;
            try {
                let rows = applyPendingSeenRows(
                    await notificationPersistenceRepository.queryNotifications({
                        userId: scope.currentUserId
                    })
                );
                if (!isCurrentNotificationScope(scope)) {
                    return rows;
                }
                if (notificationRowsRevision !== rowsRevision) {
                    rows = mergeLoadedNotificationRows(rows, get().rows);
                }
                set({
                    ...createNotificationState(rows),
                    loadStatus: 'ready',
                    // 整份重新读过：之前翻出来的历史不在 `rows` 里了，翻页状态归零。
                    historyStatus: 'idle'
                });
                notificationRowsRevision += 1;
                syncShellUnseenCount(true);
                return rows;
            } catch (error) {
                if (!isCurrentNotificationScope(scope)) {
                    return [];
                }
                const message =
                    error instanceof Error
                        ? error.message
                        : 'Failed to load VRChat notifications.';
                if (notificationRowsRevision !== rowsRevision) {
                    set({ loadStatus: 'error', detail: message });
                    syncShellUnseenCount(true);
                    throw error;
                }
                set({
                    rows: [],
                    categories: createEmptyCategories(),
                    unseenCount: 0,
                    vrccUnseenCount: 0,
                    pendingInviteCount: 0,
                    loadStatus: 'error',
                    detail: message
                });
                notificationRowsRevision += 1;
                syncShellUnseenCount(true);
                throw error;
            }
        },
        async loadOlderForCurrentUser() {
            const scope = captureNotificationScope();
            if (!scope) {
                return 0;
            }
            const state = get();
            if (
                state.historyStatus === 'loading' ||
                state.historyStatus === 'done'
            ) {
                return 0;
            }
            // 兼容入口不能因不可见的24h历史而无限扩容；抽屉已不消费此路径。
            if (state.rows.length >= NOTIFICATION_ROWS_MAX_ENTRIES) {
                set({ historyStatus: 'done' });
                return 0;
            }
            // 行已经是倒序的，尾巴就是最旧那条。首屏把全部未读都读进来了，
            // 所以「比它更早的未读」不存在，从这个点往前翻不会漏。
            const oldest = state.rows[state.rows.length - 1];
            if (!oldest) {
                set({ historyStatus: 'done' });
                return 0;
            }
            const createdAt = String(
                oldest.createdAt ?? oldest.created_at ?? ''
            ).trim();
            const id = String(oldest.id ?? '').trim();
            if (!createdAt || !id) {
                set({ historyStatus: 'done' });
                return 0;
            }

            set({ historyStatus: 'loading' });
            try {
                const page = applyPendingSeenRows(
                    await notificationPersistenceRepository.queryNotifications({
                        userId: scope.currentUserId,
                        before: { createdAt, id },
                        limit: NOTIFICATION_HISTORY_PAGE_SIZE
                    })
                );
                if (!isCurrentNotificationScope(scope)) {
                    return 0;
                }
                const currentRows = get().rows;
                const merged = mergeLoadedNotificationRows(page, currentRows);
                const next = createNotificationState(
                    merged,
                    get().detail,
                    notificationRowsCapacity(currentRows.length)
                );
                const added = next.rows.length - currentRows.length;
                set({
                    ...next,
                    historyStatus:
                        added === 0 ||
                        next.rows.length >= NOTIFICATION_ROWS_MAX_ENTRIES ||
                        page.length < NOTIFICATION_HISTORY_PAGE_SIZE
                            ? 'done'
                            : 'idle'
                });
                notificationRowsRevision += 1;
                return added;
            } catch (error) {
                set({ historyStatus: 'idle' });
                throw error;
            }
        },
        async refreshForCurrentUser() {
            const scope = captureNotificationScope();
            if (!scope) {
                return get().loadForCurrentUser();
            }
            set({ loadStatus: 'running', detail: '' });
            let syncFailed = false;
            let syncError: unknown;
            try {
                await commands.appNotificationSync();
            } catch (error) {
                syncFailed = true;
                syncError = error;
            }
            if (!isCurrentNotificationScope(scope)) {
                return [];
            }
            const rows = await get().loadForCurrentUser();
            if (!isCurrentNotificationScope(scope)) {
                return rows;
            }
            if (syncFailed) {
                set({
                    loadStatus: 'error',
                    detail:
                        syncError instanceof Error
                            ? syncError.message
                            : 'Failed to refresh VRChat notifications.'
                });
                throw syncError;
            }
            return rows;
        },
        setCenterOpen(isCenterOpen) {
            set({ isCenterOpen });
            if (isCenterOpen) {
                get()
                    .refreshForCurrentUser()
                    .catch(() => {});
            }
        },
        setCenterSource(centerSource) {
            set({ centerSource });
        },
        openCenter(source) {
            if (source) get().setCenterSource(source);
            get().setCenterOpen(true);
        },
        upsertNotification(notification: NotificationRow) {
            if (!notification?.id) {
                return;
            }
            set((state) => {
                const existing =
                    state.rows.find((row) => row.id === notification.id) || {};
                const merged = { ...existing, ...notification };
                const rows = [
                    merged,
                    ...state.rows.filter((row) => row.id !== notification.id)
                ];
                const next = createNotificationState(
                    rows,
                    state.detail,
                    notificationRowsCapacity(state.rows.length)
                );
                if (next.rows.some((row) => row.id === notification.id)) {
                    return next;
                }
                return createNotificationState(
                    [merged, ...next.rows.slice(0, -1)],
                    state.detail
                );
            });
            notificationRowsRevision += 1;
            syncShellUnseenCount();
        },
        patchNotification(id, fields) {
            const normalizedId = normalizeNotificationId(id);
            if (!normalizedId) {
                return;
            }
            set((state) => {
                let changed = false;
                const rows = state.rows.map((row: NotificationRow) => {
                    if (row.id !== normalizedId) {
                        return row;
                    }
                    const patch = nonEmptyNotificationPatch(fields);
                    if (!Object.keys(patch).length) {
                        return row;
                    }
                    const details = isRecord(row.details) ? row.details : {};
                    const detailsPatch = notificationDetailsPatch(patch);
                    changed = true;
                    return {
                        ...row,
                        ...patch,
                        ...(Object.keys(detailsPatch).length
                            ? { details: { ...details, ...detailsPatch } }
                            : {})
                    };
                });
                return changed
                    ? createNotificationStateFromSortedRows(rows, state.detail)
                    : state;
            });
            notificationRowsRevision += 1;
            syncShellUnseenCount();
        },
        expireNotifications(ids) {
            const idSet = new Set(normalizeNotificationIds(ids));
            if (!idSet.size) {
                return;
            }
            const expiresAt = new Date().toISOString();
            set((state) => {
                const rows = state.rows.map((row) =>
                    row.id && idSet.has(row.id)
                        ? {
                              ...row,
                              expiresAt,
                              expired: true,
                              seen: true
                          }
                        : row
                );
                return {
                    ...createNotificationStateFromSortedRows(
                        rows,
                        state.detail
                    ),
                    markAllSeenFailedIds: withoutFailedIds(
                        state.markAllSeenFailedIds,
                        idSet
                    )
                };
            });
            notificationRowsRevision += 1;
            syncShellUnseenCount();
            publishNotificationRowMutation('expired', [...idSet]);
        },
        removeNotification(id, scope) {
            if (!isCurrentNotificationScope(scope)) return;
            const ids = normalizeNotificationIds(id);
            const idSet = new Set(ids);
            set((state) => ({
                ...createNotificationStateFromSortedRows(
                    state.rows.filter((row) => !row.id || !idSet.has(row.id)),
                    state.detail
                ),
                markAllSeenFailedIds: withoutFailedIds(
                    state.markAllSeenFailedIds,
                    idSet
                )
            }));
            notificationRowsRevision += 1;
            syncShellUnseenCount();
            publishNotificationRowMutation('deleted', ids, scope);
        },
        markNotificationsSeen(ids, publish = true) {
            const idSet = new Set(normalizeNotificationIds(ids));
            if (!idSet.size) {
                return;
            }
            set((state) => {
                const rows = state.rows.map((row) =>
                    row.id && idSet.has(row.id)
                        ? {
                              ...row,
                              seen: true
                          }
                        : row
                );
                return {
                    ...createNotificationStateFromSortedRows(
                        rows,
                        state.detail
                    ),
                    markAllSeenFailedIds: withoutFailedIds(
                        state.markAllSeenFailedIds,
                        idSet
                    )
                };
            });
            notificationRowsRevision += 1;
            syncShellUnseenCount();
            if (publish) publishNotificationRowMutation('seen', [...idSet]);
        },
        async markNotificationSeen(notification?: NotificationRow | null) {
            const scope = captureNotificationScope();
            const auth = getCurrentAuth();
            const item = notification
                ? notificationMarkSeenBatchItem(notification)
                : null;
            if (
                !auth.currentUserId ||
                !item ||
                !isUnseenNotification(notification)
            ) {
                return;
            }
            pendingSeenIds.add(item.id);
            get().markNotificationsSeen(item.id, false);
            let failedCount = 0;
            let failureMessage = '';
            try {
                const result = await commands.appNotificationMarkSeenBatch({
                    items: [item]
                });
                if (!scope || !isCurrentNotificationScope(scope)) return;
                publishNotificationRowMutation(
                    'seen',
                    result.items.flatMap((entry) =>
                        entry.state === 'succeeded' && entry.effect === 'seen'
                            ? [entry.id]
                            : []
                    ),
                    scope
                );
                failedCount = result.failed;
                failureMessage = result.lastError || '';
                for (const resultItem of result.items) {
                    pendingSeenIds.delete(resultItem.id);
                }
                set((state) =>
                    createNotificationStateFromSortedRows(
                        applyMarkSeenResults(state.rows, result.items),
                        state.detail
                    )
                );
                notificationRowsRevision += 1;
                syncShellUnseenCount();
                if (failedCount > 0) {
                    await get().loadForCurrentUser();
                }
            } catch (error) {
                pendingSeenIds.delete(item.id);
                await get()
                    .loadForCurrentUser()
                    .catch(() => {});
                throw error;
            } finally {
                pendingSeenIds.delete(item.id);
            }
            if (failedCount > 0) {
                throw new Error(
                    failureMessage || 'Failed to mark the notification as seen.'
                );
            }
        },
        async markAllSeen(source = 'all') {
            const scope = captureNotificationScope();
            const rows =
                source === 'all'
                    ? get().rows
                    : get().rows.filter((row) =>
                          source === 'vrcc'
                              ? isVrccNotification(row)
                              : !isVrccNotification(row)
                      );
            const unseenRows = getUnseenRows(rows);
            const pendingInvites = rows.filter(isPendingInvite);
            if (
                !scope ||
                get().markAllSeenProgress ||
                (!unseenRows.length && !pendingInvites.length)
            ) {
                return { failedCount: 0 };
            }

            const dismissTargets: {
                notification: NotificationRow;
                response: NotificationResponse;
            }[] = [];
            const seenRows: NotificationRow[] = [];
            for (const notification of unseenRows) {
                const response = getDismissResponse(notification.responses);
                if (response) {
                    dismissTargets.push({ notification, response });
                } else {
                    seenRows.push(notification);
                }
            }

            const items = seenRows.flatMap<NotificationMarkSeenBatchItem>(
                (notification) => {
                    const item = notificationMarkSeenBatchItem(notification);
                    return item ? [item] : [];
                }
            );
            const ids = items.map((item) => item.id);
            const serialIds = [
                ...dismissTargets.map((target) => target.notification.id),
                ...pendingInvites.map((notification) => notification.id)
            ].map((id) => normalizeNotificationId(id));
            const updateProgress = (
                update: (progress: MarkAllSeenProgress) => MarkAllSeenProgress
            ) => {
                if (!isCurrentNotificationScope(scope)) {
                    return;
                }
                set((state) =>
                    state.markAllSeenProgress
                        ? {
                              markAllSeenProgress: update(
                                  state.markAllSeenProgress
                              )
                          }
                        : state
                );
            };
            set({
                markAllSeenProgress: {
                    total: ids.length + serialIds.length,
                    done: 0,
                    activeId: '',
                    queuedIds: serialIds
                },
                markAllSeenFailedIds: []
            });

            let failedCount = 0;
            const failedIds: string[] = [];
            const runSerialStep = async (
                notification: NotificationRow,
                action: () => Promise<void>,
                warning: string
            ) => {
                const id = normalizeNotificationId(notification.id);
                updateProgress((progress) => ({
                    ...progress,
                    activeId: id,
                    queuedIds: progress.queuedIds.filter(
                        (queuedId) => queuedId !== id
                    )
                }));
                try {
                    await action();
                    if (isCurrentNotificationScope(scope)) {
                        get().expireNotifications(id);
                    }
                } catch (error) {
                    failedCount += 1;
                    failedIds.push(id);
                    console.warn(warning, error);
                }
                updateProgress((progress) => ({
                    ...progress,
                    activeId: '',
                    done: progress.done + 1
                }));
            };

            try {
                if (ids.length) {
                    for (const id of ids) {
                        pendingSeenIds.add(id);
                    }
                    get().markNotificationsSeen(ids, false);
                    try {
                        const result =
                            await commands.appNotificationMarkSeenBatch({
                                items
                            });
                        if (!isCurrentNotificationScope(scope))
                            return { failedCount };
                        publishNotificationRowMutation(
                            'seen',
                            result.items.flatMap((entry) =>
                                entry.state === 'succeeded' &&
                                entry.effect === 'seen'
                                    ? [entry.id]
                                    : []
                            ),
                            scope
                        );
                        failedCount += result.failed;
                        const failedSeenIds = new Set<string>();
                        for (const item of result.items) {
                            pendingSeenIds.delete(item.id);
                            if (item.state === 'failed') {
                                failedSeenIds.add(item.id);
                                console.warn(
                                    'Failed to mark VRChat notification as seen:',
                                    item.message
                                );
                            }
                        }
                        failedIds.push(...failedSeenIds);
                        set((state) =>
                            createNotificationStateFromSortedRows(
                                applyMarkSeenResults(
                                    state.rows,
                                    result.items
                                ).map((row) =>
                                    row.id && failedSeenIds.has(row.id)
                                        ? { ...row, seen: false }
                                        : row
                                ),
                                state.detail
                            )
                        );
                        notificationRowsRevision += 1;
                        syncShellUnseenCount();
                    } catch (error) {
                        for (const id of ids) {
                            pendingSeenIds.delete(id);
                        }
                        await get()
                            .loadForCurrentUser()
                            .catch(() => {});
                        throw error;
                    } finally {
                        for (const id of ids) {
                            pendingSeenIds.delete(id);
                        }
                    }
                    updateProgress((progress) => ({
                        ...progress,
                        done: progress.done + ids.length
                    }));
                }

                for (const target of dismissTargets) {
                    if (!isCurrentNotificationScope(scope)) {
                        break;
                    }
                    await runSerialStep(
                        target.notification,
                        () =>
                            sendNotificationButtonResponse({
                                currentUserId: scope.currentUserId,
                                notification: target.notification,
                                response: target.response
                            }),
                        'Failed to dismiss VRChat notification:'
                    );
                }
                for (const notification of pendingInvites) {
                    if (!isCurrentNotificationScope(scope)) {
                        break;
                    }
                    await runSerialStep(
                        notification,
                        () =>
                            expireNotificationLocally({
                                currentUserId: scope.currentUserId,
                                notification
                            }),
                        'Failed to ignore VRChat notification locally:'
                    );
                }

                if (
                    isCurrentNotificationScope(scope) &&
                    (failedCount > 0 || serialIds.length > 0)
                ) {
                    await get().loadForCurrentUser();
                }
            } finally {
                if (isCurrentNotificationScope(scope)) {
                    set({
                        markAllSeenProgress: null,
                        markAllSeenFailedIds: failedIds
                    });
                }
            }
            return { failedCount };
        },
        resetVrcNotificationState() {
            notificationScopeGeneration += 1;
            notificationRowsRevision += 1;
            set({
                rows: [],
                categories: createEmptyCategories(),
                unseenCount: 0,
                vrccUnseenCount: 0,
                pendingInviteCount: 0,
                isCenterOpen: false,
                centerSource: 'vrchat',
                loadStatus: 'idle',
                historyStatus: 'idle',
                detail: '',
                markAllSeenProgress: null,
                markAllSeenFailedIds: []
            });
            syncShellUnseenCount();
        }
    })
);
