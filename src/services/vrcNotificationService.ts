import {
    commands,
    type NotificationMarkSeenBatchItem,
    type NotificationMarkSeenEffect,
    type NotificationMarkSeenItemResult
} from '@/platform/tauri/bindings';
import notificationPersistenceRepository, {
    NOTIFICATION_LIST_LOAD_LIMIT,
    NOTIFICATION_OLDER_PAGE_SIZE,
    notificationListCursorOf
} from '@/repositories/notificationPersistenceRepository';
import type {
    NotificationResponse,
    NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import i18n from '@/services/i18nService';
import { sendNotificationButtonResponse } from '@/services/notificationActionService';
import {
    setShellVrcUnseenNotificationCount,
    syncShellNotificationDot
} from '@/services/shellNotificationDotService';
import { isInviteNotificationType } from '@/shared/utils/notificationLifecycle';
import { getDismissResponse } from '@/shared/utils/notificationResponse';
import { shouldMarkSeenRemotely } from '@/shared/utils/notificationSeen';
import {
    isUnreadInvite,
    isUnseenNotification,
    RECENT_WINDOW_MS
} from '@/shared/utils/notificationSeen';
import { isVrccNotification } from '@/shared/utils/vrccNotification';
import { useRuntimeStore } from '@/state/runtimeStore';
import {
    isRecentDismissible,
    type MarkAllSeenProgress,
    type MarkAllSeenResult,
    type MarkNotificationReadResult,
    applyReadEffects,
    mergeLoadedNotificationRows,
    type NotificationPatch,
    type NotificationMarkAllSource,
    type NotificationCenterSource,
    useVrcNotificationStore
} from '@/state/vrcNotificationStore';

const pendingReadEffects = new Map<string, NotificationMarkSeenEffect>();
let notificationScopeGeneration = 0;
let notificationRowsRevision = 0;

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

const notificationScopeListeners = new Set<() => void>();
export function subscribeNotificationScope(listener: () => void) {
    notificationScopeListeners.add(listener);
    return () => {
        notificationScopeListeners.delete(listener);
    };
}
export function getNotificationScopeGeneration() {
    return notificationScopeGeneration;
}

function normalizeNotificationId(value: string | null | undefined): string {
    return value?.trim() ?? '';
}

function normalizeNotificationIds(value: string | string[]): string[] {
    return (Array.isArray(value) ? value : [value])
        .map((entry) => normalizeNotificationId(entry))
        .filter(Boolean);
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

export function isCurrentNotificationScope(
    scope: NotificationOperationScope
): boolean {
    const auth = getCurrentAuth();
    return (
        notificationScopeGeneration === scope.generation &&
        String(auth.currentUserId || '') === scope.currentUserId &&
        String(auth.currentUserEndpoint || '') === scope.currentUserEndpoint
    );
}

function canMarkNotificationRead(notification: NotificationRow): boolean {
    return isUnseenNotification(notification) || isUnreadInvite(notification);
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

function syncShellUnseenCount(force = false) {
    const state = useVrcNotificationStore.getState();
    setShellVrcUnseenNotificationCount(
        state.unseenCount - state.vrccUnseenCount
    );
    if (force) {
        syncShellNotificationDot(true);
    }
}

function syncRowsChanged() {
    notificationRowsRevision += 1;
    syncShellUnseenCount();
}

function applyReadEffectsToStore(
    effects: ReadonlyMap<string, NotificationMarkSeenEffect>
) {
    useVrcNotificationStore.getState().applyReadEffects(effects);
    syncRowsChanged();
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
        if (isCurrentNotificationScope(scope))
            for (const id of effects.keys()) {
                pendingReadEffects.delete(id);
            }
        if (isCurrentNotificationScope(scope)) {
            await loadVrcNotificationsForCurrentUser().catch(() => {});
        }
        throw error;
    }
    if (isCurrentNotificationScope(scope))
        for (const id of effects.keys()) {
            pendingReadEffects.delete(id);
        }
    if (isCurrentNotificationScope(scope)) {
        applyReadEffectsToStore(readResultEffects(result.items));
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

export async function loadVrcNotificationsForCurrentUser({
    fromTop = false
}: { fromTop?: boolean } = {}): Promise<NotificationRow[]> {
    const store = useVrcNotificationStore.getState();
    const scope = captureNotificationScope();
    if (!scope) {
        store.clearRows(
            'idle',
            i18n.t('view.notifications.toast.no_current_user_session')
        );
        notificationRowsRevision += 1;
        syncShellUnseenCount(true);
        return [];
    }

    store.setLoadState('running', '');
    const rowsRevision = notificationRowsRevision;
    const limit = fromTop
        ? NOTIFICATION_LIST_LOAD_LIMIT
        : Math.max(NOTIFICATION_LIST_LOAD_LIMIT, store.loadedLimit);
    try {
        const loadedRows =
            await notificationPersistenceRepository.queryNotifications({
                userId: scope.currentUserId,
                limit
            });
        let rows = applyReadEffects(loadedRows, pendingReadEffects);
        if (!isCurrentNotificationScope(scope)) {
            return rows;
        }
        if (notificationRowsRevision !== rowsRevision) {
            rows = mergeLoadedNotificationRows(
                rows,
                useVrcNotificationStore.getState().rows
            );
        }
        store.setLoadedRows(
            rows,
            loadedRows.length >= limit
                ? notificationListCursorOf(loadedRows.at(-1))
                : null,
            limit
        );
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
            store.setLoadState('error', message);
            syncShellUnseenCount(true);
            throw error;
        }
        store.clearRows('error', message);
        notificationRowsRevision += 1;
        syncShellUnseenCount(true);
        throw error;
    }
}

let olderNotificationsRequest: Promise<void> | null = null;

export function loadOlderVrcNotificationsForCurrentUser(): Promise<void> {
    if (olderNotificationsRequest) {
        return olderNotificationsRequest;
    }
    const scope = captureNotificationScope();
    const cursor = useVrcNotificationStore.getState().olderCursor;
    if (!scope || !cursor) {
        return Promise.resolve();
    }
    olderNotificationsRequest = (async () => {
        try {
            const loadedRows =
                await notificationPersistenceRepository.queryNotifications({
                    userId: scope.currentUserId,
                    before: cursor,
                    limit: NOTIFICATION_OLDER_PAGE_SIZE
                });
            const store = useVrcNotificationStore.getState();
            if (
                !isCurrentNotificationScope(scope) ||
                store.olderCursor !== cursor
            ) {
                return;
            }
            store.appendOlderRows(
                applyReadEffects(loadedRows, pendingReadEffects),
                loadedRows.length >= NOTIFICATION_OLDER_PAGE_SIZE
                    ? notificationListCursorOf(loadedRows.at(-1))
                    : null
            );
            syncRowsChanged();
        } finally {
            olderNotificationsRequest = null;
        }
    })();
    return olderNotificationsRequest;
}

export async function refreshVrcNotificationsForCurrentUser(): Promise<
    NotificationRow[]
> {
    const scope = captureNotificationScope();
    if (!scope) {
        return loadVrcNotificationsForCurrentUser();
    }
    useVrcNotificationStore.getState().setLoadState('running', '');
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
    const rows = await loadVrcNotificationsForCurrentUser();
    if (!isCurrentNotificationScope(scope)) {
        return rows;
    }
    if (syncFailed) {
        useVrcNotificationStore
            .getState()
            .setLoadState(
                'error',
                syncError instanceof Error
                    ? syncError.message
                    : 'Failed to refresh VRChat notifications.'
            );
        throw syncError;
    }
    return rows;
}

export function setVrcNotificationCenterOpen(isCenterOpen: boolean): void {
    useVrcNotificationStore.getState().setCenterOpen(isCenterOpen);
    if (isCenterOpen) {
        refreshVrcNotificationsForCurrentUser().catch(() => {});
    }
}

export function openVrcNotificationCenter(
    source?: NotificationCenterSource
): void {
    if (source) useVrcNotificationStore.getState().setCenterSource(source);
    setVrcNotificationCenterOpen(true);
}

export function upsertVrcNotification(notification: NotificationRow): void {
    if (!notification?.id) {
        return;
    }
    useVrcNotificationStore.getState().upsertNotification(notification);
    syncRowsChanged();
}

export function patchVrcNotification(
    id: string,
    fields: NotificationPatch
): void {
    const normalizedId = normalizeNotificationId(id);
    if (!normalizedId) {
        return;
    }
    useVrcNotificationStore.getState().patchNotification(normalizedId, fields);
    syncRowsChanged();
}

export function expireVrcNotifications(ids: string | string[]): void {
    const idSet = new Set(normalizeNotificationIds(ids));
    if (!idSet.size) {
        return;
    }
    useVrcNotificationStore.getState().expireNotifications(idSet);
    syncRowsChanged();
    publishNotificationRowMutation('expired', [...idSet]);
}

export function markVrcNotificationsSeen(
    ids: string | string[],
    publish = true
): void {
    const idSet = new Set(normalizeNotificationIds(ids));
    if (!idSet.size) {
        return;
    }
    useVrcNotificationStore.getState().markNotificationsSeen(idSet);
    syncRowsChanged();
    if (publish) publishNotificationRowMutation('seen', [...idSet]);
}

export async function markVrcNotificationRead(
    notification?: NotificationRow | null
): Promise<MarkNotificationReadResult> {
    const scope = captureNotificationScope();
    const item = notification
        ? notificationMarkSeenBatchItem(notification)
        : null;
    if (
        !scope ||
        !notification ||
        !item ||
        (!canMarkNotificationRead(notification) &&
            !useVrcNotificationStore
                .getState()
                .markAllSeenFailedIds.includes(item.id))
    ) {
        return { remoteFailed: false, message: '' };
    }
    const effects = new Map([[item.id, optimisticReadEffect(notification)]]);
    const retrying = useVrcNotificationStore
        .getState()
        .markAllSeenFailedIds.includes(item.id);
    let result;
    try {
        result = await runMarkReadBatch(scope, [item], effects);
    } catch (error) {
        if (retrying && isCurrentNotificationScope(scope))
            useVrcNotificationStore.getState().flagReadFailure(item.id);
        throw error;
    }
    const failed = result.items.find(
        (resultItem) => resultItem.state === 'remoteFailed'
    );
    if (failed && isCurrentNotificationScope(scope)) {
        useVrcNotificationStore.getState().flagReadFailure(failed.id);
    }
    return {
        remoteFailed: Boolean(failed),
        message: failed?.message || ''
    };
}

export function hideVrcNotificationsFromDrawer(ids: string | string[]): void {
    const idSet = new Set(normalizeNotificationIds(ids));
    if (idSet.size) {
        useVrcNotificationStore.getState().hideFromDrawer(idSet);
    }
}

export async function markAllVrcNotificationsSeen(
    source: NotificationMarkAllSource = 'all'
): Promise<MarkAllSeenResult> {
    const store = useVrcNotificationStore.getState();
    const scope = captureNotificationScope();
    if (!scope || store.markAllSeenProgress) {
        return { failedCount: 0 };
    }
    if (source !== 'vrcc') {
        hideVrcNotificationsFromDrawer(
            Object.values(store.categories).flatMap((bucket) =>
                bucket.recent
                    .filter((row) => row.type === 'groupChange')
                    .map((row) => row.id ?? '')
            )
        );
    }

    const recentCutoff = Date.now() - RECENT_WINDOW_MS;
    const rows =
        source === 'all'
            ? store.rows
            : store.rows.filter(
                  (row) => isVrccNotification(row) === (source === 'vrcc')
              );
    // Local-first remote failures are already seen/expired. Retry from the
    // store's failure ledger, never from transient progress queues.
    const retryIds = new Set(store.markAllSeenFailedIds);
    const retryActions = store.markAllSeenFailureActions;
    const readableRows = rows.filter(
        (row) =>
            canMarkNotificationRead(row) ||
            (!isVrccNotification(row) &&
                isRecentDismissible(row, recentCutoff)) ||
            Boolean(row.id && retryIds.has(row.id))
    );
    if (!readableRows.length) {
        return { failedCount: 0 };
    }

    const dismissTargets: {
        notification: NotificationRow;
        response: NotificationResponse;
    }[] = [];
    const readRows: NotificationRow[] = [];
    for (const notification of readableRows) {
        const response =
            (!retryIds.has(normalizeNotificationId(notification.id)) ||
                retryActions[String(notification.id)] === 'dismiss') &&
            (retryActions[String(notification.id)] === 'dismiss' ||
                isUnseenNotification(notification) ||
                (!isVrccNotification(notification) &&
                    isRecentDismissible(notification, recentCutoff)))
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
        store.updateMarkAllSeenProgress(update);
    };
    const attemptedIds = new Set([
        ...readBatch.items.map((item) => item.id),
        ...dismissIds
    ]);
    store.startMarkAllSeen(
        {
            total: readBatch.items.length + dismissIds.length,
            done: 0,
            activeId: '',
            queuedIds: dismissIds
        },
        attemptedIds
    );

    const failedIds: string[] = [];
    const failureActions: Record<string, 'read' | 'dismiss'> = {};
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
                failureActions[result.id] = 'read';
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
            unresolvedRetryIds.delete(id);
            try {
                await sendNotificationButtonResponse({
                    currentUserId: scope.currentUserId,
                    notification: target.notification,
                    response: target.response
                });
                if (isCurrentNotificationScope(scope)) {
                    expireVrcNotifications(id);
                }
            } catch (error) {
                if (isUnseenNotification(target.notification))
                    failedDismissRows.push(target.notification);
                else {
                    failedIds.push(id);
                    failureActions[id] = 'dismiss';
                }
                console.warn('Failed to dismiss VRChat notification:', error);
            }
            updateProgress((progress) => ({
                ...progress,
                activeId: '',
                done: progress.done + 1
            }));
        }

        const fallbackBatch = toMarkReadBatch(failedDismissRows);
        if (fallbackBatch.items.length && isCurrentNotificationScope(scope)) {
            const result = await runMarkReadBatch(
                scope,
                fallbackBatch.items,
                fallbackBatch.effects
            );
            collectRemoteFailures(result.items);
        }

        if (isCurrentNotificationScope(scope) && dismissIds.length) {
            await loadVrcNotificationsForCurrentUser();
        }
    } catch (error) {
        // A rejected IPC confirms no remote retry result. Keep prior
        // failed attempts available instead of reporting a false clear.
        for (const id of unresolvedRetryIds) {
            if (!failedIds.includes(id)) {
                failedIds.push(id);
                failureActions[id] = retryActions[id] ?? 'read';
            }
        }
        throw error;
    } finally {
        if (isCurrentNotificationScope(scope)) {
            store.finishMarkAllSeen(failedIds, attemptedIds, failureActions);
        }
    }
    return { failedCount: failedIds.length };
}

export function resetVrcNotificationState(): void {
    notificationScopeGeneration += 1;
    pendingReadEffects.clear();
    notificationRowsRevision += 1;
    useVrcNotificationStore.getState().reset();
    for (const listener of notificationScopeListeners) listener();
    syncShellUnseenCount();
}

export function removeVrcNotification(
    id: string,
    scope: NotificationOperationScope
): void {
    if (!isCurrentNotificationScope(scope)) return;
    const ids = normalizeNotificationIds(id);
    useVrcNotificationStore.getState().removeNotification(new Set(ids));
    syncRowsChanged();
    publishNotificationRowMutation('deleted', ids, scope);
}
