import { create } from 'zustand';

import {
    commands,
    type NotificationMarkSeenBatchItem,
    type NotificationMarkSeenEffect,
    type NotificationMarkSeenItemResult
} from '@/platform/tauri/bindings';
import notificationPersistenceRepository from '@/repositories/notificationPersistenceRepository';
import type {
    NotificationResponse,
    NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { sendNotificationButtonResponse } from '@/services/notificationActionService';
import {
    getNotificationCategory,
    getNotificationTs
} from '@/shared/utils/notificationCategory';
import { isInviteNotificationType } from '@/shared/utils/notificationLifecycle';
import { getDismissResponse } from '@/shared/utils/notificationResponse';
import {
    isNotificationExpired,
    isUnseenNotification,
    shouldMarkSeenRemotely,
    RECENT_WINDOW_MS
} from '@/shared/utils/notificationSeen';
import { isRecord } from '@/shared/utils/record';
import { isVrccNotification } from '@/shared/utils/vrccNotification';
import { useRuntimeStore } from '@/state/runtimeStore';
import { useShellStore } from '@/state/shellStore';

const pendingReadEffects = new Map<string, NotificationMarkSeenEffect>();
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
export type MarkNotificationReadResult = {
    remoteFailed: boolean;
    message: string;
};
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
    markNotificationRead(
        notification?: NotificationRow | null
    ): Promise<MarkNotificationReadResult>;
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

function isPendingInvite(notification: NotificationRow): boolean {
    return (
        isInviteNotificationType(notification.type) &&
        !isNotificationExpired(notification)
    );
}

function canMarkNotificationRead(notification: NotificationRow): boolean {
    return isUnseenNotification(notification) || isPendingInvite(notification);
}

function notificationMarkSeenBatchItem(
    notification: NotificationRow
): NotificationMarkSeenBatchItem | null {
    const id = normalizeNotificationId(notification.id);
    if (!id) {
        return null;
    }
    return {
        id,
        version: Number(notification.version) || 1,
        type: String(notification.type || ''),
        location: shouldMarkSeenRemotely(notification) ? 'remote' : 'local'
    };
}

function optimisticReadEffect(
    notification: NotificationRow
): NotificationMarkSeenEffect {
    return isInviteNotificationType(notification.type) &&
        (Number(notification.version) || 1) < 2
        ? 'expired'
        : 'seen';
}

function applyReadEffects(
    rows: NotificationRow[],
    effects: ReadonlyMap<string, NotificationMarkSeenEffect>
): NotificationRow[] {
    if (!effects.size) {
        return rows;
    }
    const expiresAt = new Date().toISOString();
    return rows.map((row) => {
        const effect = row.id ? effects.get(row.id) : undefined;
        if (effect === 'expired') {
            return { ...row, expiresAt, expired: true, seen: true };
        }
        return effect === 'seen' ? { ...row, seen: true } : row;
    });
}

function readResultEffects(
    results: NotificationMarkSeenItemResult[]
): Map<string, NotificationMarkSeenEffect> {
    return new Map(results.map((result) => [result.id, result.effect]));
}

function toMarkReadBatch(rows: NotificationRow[]) {
    const items: NotificationMarkSeenBatchItem[] = [];
    const effects = new Map<string, NotificationMarkSeenEffect>();
    for (const notification of rows) {
        const item = notificationMarkSeenBatchItem(notification);
        if (item) {
            items.push(item);
            effects.set(item.id, optimisticReadEffect(notification));
        }
    }
    return { items, effects };
}

function applyReadEffectsToStore(
    effects: ReadonlyMap<string, NotificationMarkSeenEffect>
) {
    const idSet = new Set(effects.keys());
    useVrcNotificationStore.setState((state) => ({
        ...createNotificationStateFromSortedRows(
            applyReadEffects(state.rows, effects),
            state.detail
        ),
        markAllSeenFailedIds: withoutFailedIds(
            state.markAllSeenFailedIds,
            idSet
        )
    }));
    notificationRowsRevision += 1;
    syncShellUnseenCount();
}

async function runMarkReadBatch(
    scope: NotificationOperationScope,
    items: NotificationMarkSeenBatchItem[],
    effects: ReadonlyMap<string, NotificationMarkSeenEffect>
) {
    for (const [id, effect] of effects) {
        pendingReadEffects.set(id, effect);
    }
    applyReadEffectsToStore(effects);
    let result: Awaited<
        ReturnType<typeof commands.appNotificationMarkSeenBatch>
    >;
    try {
        result = await commands.appNotificationMarkSeenBatch({ items });
    } catch (error) {
        for (const id of effects.keys()) {
            pendingReadEffects.delete(id);
        }
        if (isCurrentNotificationScope(scope)) {
            await useVrcNotificationStore
                .getState()
                .loadForCurrentUser()
                .catch(() => {});
        }
        throw error;
    }
    for (const id of effects.keys()) {
        pendingReadEffects.delete(id);
    }
    if (isCurrentNotificationScope(scope)) {
        applyReadEffectsToStore(readResultEffects(result.items));
        // The backend commits all local effects before attempting remote reads.
        // RemoteFailed therefore still confirms the local seen/expired mutation.
        for (const kind of ['seen', 'expired'] as const) {
            publishNotificationRowMutation(
                kind,
                result.items
                    .filter((item) => item.effect === kind)
                    .map((item) => item.id),
                scope
            );
        }
    }
    return result;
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

type NotificationRetryState = Partial<
    Pick<VrcNotificationStore, 'rows' | 'markAllSeenFailedIds'>
>;

function hasFailedRowsForSource(
    state: NotificationRetryState,
    source: NotificationMarkAllSource
): boolean {
    const failedIds = new Set(state.markAllSeenFailedIds ?? []);
    return (state.rows ?? []).some(
        (row) =>
            Boolean(row.id && failedIds.has(row.id)) &&
            (source === 'all' ||
                (source === 'vrcc'
                    ? isVrccNotification(row)
                    : !isVrccNotification(row)))
    );
}

export function selectCanMarkAllSeen(
    state: Pick<
        VrcNotificationStore,
        'unseenCount' | 'pendingInviteCount' | 'markAllSeenProgress'
    > &
        NotificationRetryState
): boolean {
    return (
        state.markAllSeenProgress === null &&
        (state.unseenCount > 0 ||
            state.pendingInviteCount > 0 ||
            hasFailedRowsForSource(state, 'all'))
    );
}

export function selectCanMarkAllSeenForSource(
    state: Pick<
        VrcNotificationStore,
        | 'unseenCount'
        | 'vrccUnseenCount'
        | 'pendingInviteCount'
        | 'markAllSeenProgress'
    > &
        NotificationRetryState,
    source: NotificationMarkAllSource = 'all'
): boolean {
    if (source === 'all') return selectCanMarkAllSeen(state);
    if (state.markAllSeenProgress !== null) return false;
    return (
        hasFailedRowsForSource(state, source) ||
        (source === 'vrcc'
            ? state.vrccUnseenCount > 0
            : state.unseenCount > state.vrccUnseenCount ||
              state.pendingInviteCount > 0)
    );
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
                let rows = applyReadEffects(
                    await notificationPersistenceRepository.queryNotifications({
                        userId: scope.currentUserId
                    }),
                    pendingReadEffects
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
                const page = applyReadEffects(
                    await notificationPersistenceRepository.queryNotifications({
                        userId: scope.currentUserId,
                        before: { createdAt, id },
                        limit: NOTIFICATION_HISTORY_PAGE_SIZE
                    }),
                    pendingReadEffects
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
        async markNotificationRead(notification?: NotificationRow | null) {
            const scope = captureNotificationScope();
            const item = notification
                ? notificationMarkSeenBatchItem(notification)
                : null;
            if (
                !scope ||
                !notification ||
                !item ||
                (!canMarkNotificationRead(notification) &&
                    !get().markAllSeenFailedIds.includes(item.id))
            ) {
                return { remoteFailed: false, message: '' };
            }
            const effects = new Map([
                [item.id, optimisticReadEffect(notification)]
            ]);
            const retrying = get().markAllSeenFailedIds.includes(item.id);
            let result: Awaited<ReturnType<typeof runMarkReadBatch>>;
            try {
                result = await runMarkReadBatch(scope, [item], effects);
            } catch (error) {
                if (retrying && isCurrentNotificationScope(scope)) {
                    set((state) => ({
                        markAllSeenFailedIds: [
                            ...withoutFailedIds(
                                state.markAllSeenFailedIds,
                                new Set([item.id])
                            ),
                            item.id
                        ]
                    }));
                }
                throw error;
            }
            const failed = result.items.find(
                (resultItem) => resultItem.state === 'remoteFailed'
            );
            if (failed && isCurrentNotificationScope(scope)) {
                set((state) => ({
                    markAllSeenFailedIds: [
                        ...withoutFailedIds(
                            state.markAllSeenFailedIds,
                            new Set([failed.id])
                        ),
                        failed.id
                    ]
                }));
            }
            return {
                remoteFailed: Boolean(failed),
                message: failed?.message || ''
            };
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
            // Local-first remote failures are already seen/expired. Retry from
            // the store's failure ledger, never from transient progress queues.
            const retryIds = new Set(get().markAllSeenFailedIds);
            const readableRows = rows.filter(
                (row) =>
                    canMarkNotificationRead(row) ||
                    Boolean(row.id && retryIds.has(row.id))
            );
            if (!scope || get().markAllSeenProgress || !readableRows.length) {
                return { failedCount: 0 };
            }

            const dismissTargets: {
                notification: NotificationRow;
                response: NotificationResponse;
            }[] = [];
            const readRows: NotificationRow[] = [];
            for (const notification of readableRows) {
                const response =
                    !retryIds.has(normalizeNotificationId(notification.id)) &&
                    isUnseenNotification(notification)
                        ? getDismissResponse(notification.responses)
                        : null;
                if (response) {
                    dismissTargets.push({ notification, response });
                } else {
                    readRows.push(notification);
                }
            }

            const readBatch = toMarkReadBatch(readRows);
            const dismissIds = dismissTargets.map((target) =>
                normalizeNotificationId(target.notification.id)
            );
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
            const attemptedIds = new Set([
                ...readBatch.items.map((item) => item.id),
                ...dismissIds
            ]);
            set((state) => ({
                markAllSeenProgress: {
                    total: readBatch.items.length + dismissIds.length,
                    done: 0,
                    activeId: '',
                    queuedIds: dismissIds
                },
                markAllSeenFailedIds: withoutFailedIds(
                    state.markAllSeenFailedIds,
                    attemptedIds
                )
            }));

            const failedIds: string[] = [];
            const unresolvedRetryIds = new Set(
                [...attemptedIds].filter((id) => retryIds.has(id))
            );
            const collectRemoteFailures = (
                results: NotificationMarkSeenItemResult[]
            ) => {
                for (const result of results) {
                    unresolvedRetryIds.delete(result.id);
                    if (result.state === 'remoteFailed') {
                        failedIds.push(result.id);
                        console.warn(
                            'Failed to mark VRChat notification as seen:',
                            result.message
                        );
                    }
                }
            };

            try {
                if (readBatch.items.length) {
                    const result = await runMarkReadBatch(
                        scope,
                        readBatch.items,
                        readBatch.effects
                    );
                    collectRemoteFailures(result.items);
                    updateProgress((progress) => ({
                        ...progress,
                        done: progress.done + readBatch.items.length
                    }));
                }

                const failedDismissRows: NotificationRow[] = [];
                for (const target of dismissTargets) {
                    if (!isCurrentNotificationScope(scope)) {
                        break;
                    }
                    const id = normalizeNotificationId(target.notification.id);
                    updateProgress((progress) => ({
                        ...progress,
                        activeId: id,
                        queuedIds: progress.queuedIds.filter(
                            (queuedId) => queuedId !== id
                        )
                    }));
                    try {
                        await sendNotificationButtonResponse({
                            currentUserId: scope.currentUserId,
                            notification: target.notification,
                            response: target.response
                        });
                        if (isCurrentNotificationScope(scope)) {
                            get().expireNotifications(id);
                        }
                    } catch (error) {
                        failedDismissRows.push(target.notification);
                        console.warn(
                            'Failed to dismiss VRChat notification:',
                            error
                        );
                    }
                    updateProgress((progress) => ({
                        ...progress,
                        activeId: '',
                        done: progress.done + 1
                    }));
                }

                const fallbackBatch = toMarkReadBatch(failedDismissRows);
                if (
                    fallbackBatch.items.length &&
                    isCurrentNotificationScope(scope)
                ) {
                    const result = await runMarkReadBatch(
                        scope,
                        fallbackBatch.items,
                        fallbackBatch.effects
                    );
                    collectRemoteFailures(result.items);
                }

                if (isCurrentNotificationScope(scope) && dismissIds.length) {
                    await get().loadForCurrentUser();
                }
            } catch (error) {
                // A rejected IPC confirms no remote retry result. Keep prior
                // failed attempts available instead of reporting a false clear.
                for (const id of unresolvedRetryIds) {
                    if (!failedIds.includes(id)) {
                        failedIds.push(id);
                    }
                }
                throw error;
            } finally {
                if (isCurrentNotificationScope(scope)) {
                    set((state) => ({
                        markAllSeenProgress: null,
                        markAllSeenFailedIds: [
                            ...withoutFailedIds(
                                state.markAllSeenFailedIds,
                                attemptedIds
                            ),
                            ...failedIds
                        ]
                    }));
                }
            }
            return { failedCount: failedIds.length };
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
