import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { NotificationMarkSeenBatchItem } from '@/platform/tauri/bindings';
import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import i18n from '@/services/i18nService';
import {
    captureNotificationScope,
    removeVrcNotification,
    subscribeNotificationRowMutations
} from '@/services/vrcNotificationService';

type Deferred<T> = {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(reason?: unknown): void;
};

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

const notificationRepositoryMock = vi.hoisted(() => ({
    queryNotifications: vi.fn()
}));

const commandMocks = vi.hoisted(() => ({
    markSeenBatch: vi.fn(),
    sync: vi.fn()
}));

const notificationActionMocks = vi.hoisted(() => ({
    sendNotificationButtonResponse: vi.fn()
}));

vi.mock('@/platform/tauri/bindings', () => ({
    commands: {
        appNotificationMarkSeenBatch: commandMocks.markSeenBatch,
        appNotificationSync: commandMocks.sync
    }
}));

vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (importOriginal) => ({
        ...(await importOriginal<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        default: notificationRepositoryMock
    })
);

vi.mock('@/services/notificationActionService', () => ({
    sendNotificationButtonResponse:
        notificationActionMocks.sendNotificationButtonResponse
}));

vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: vi.fn(() => Promise.resolve()),
    setTaskbarOverlayNotification: vi.fn(() => Promise.resolve())
}));

import { useRuntimeStore } from '@/state/runtimeStore';
import { useShellStore } from '@/state/shellStore';
import {
    selectCanMarkAllSeen,
    selectCanMarkAllSeenForSource,
    selectMarkAllSeenRowState,
    useVrcNotificationStore
} from '@/state/vrcNotificationStore';

import {
    expireVrcNotifications,
    hideVrcNotificationsFromDrawer,
    loadOlderVrcNotificationsForCurrentUser,
    loadVrcNotificationsForCurrentUser,
    markAllVrcNotificationsSeen,
    markVrcNotificationRead,
    markVrcNotificationsSeen,
    openVrcNotificationCenter,
    patchVrcNotification,
    refreshVrcNotificationsForCurrentUser,
    resetVrcNotificationState,
    setVrcNotificationCenterOpen,
    upsertVrcNotification
} from './vrcNotificationService';

describe('vrcNotificationService', () => {
    beforeEach(() => {
        notificationRepositoryMock.queryNotifications.mockReset();
        commandMocks.markSeenBatch.mockReset();
        commandMocks.sync.mockReset();
        notificationActionMocks.sendNotificationButtonResponse.mockReset();
        notificationActionMocks.sendNotificationButtonResponse.mockResolvedValue(
            undefined
        );
        commandMocks.markSeenBatch.mockImplementation(
            async ({ items }: { items: NotificationMarkSeenBatchItem[] }) => ({
                total: items.length,
                succeeded: items.length,
                failed: 0,
                items: items.map((item) => ({
                    id: item.id,
                    state: 'succeeded',
                    effect:
                        item.version < 2 &&
                        (item.type === 'invite' ||
                            item.type === 'requestInvite')
                            ? 'expired'
                            : 'seen',
                    attempts: 1,
                    message: ''
                })),
                lastError: null
            })
        );
        commandMocks.sync.mockResolvedValue({
            v1Count: 0,
            v2Count: 0,
            hiddenFriendRequestCount: 0,
            truncated: false
        });
        useRuntimeStore.getState().resetRuntimeState();
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_me',
            currentUserEndpoint: 'https://api.example.test/api/1'
        });
        resetVrcNotificationState();
    });

    it('publishes local read delta only after commit confirmation, including remote failures', async () => {
        const listener = vi.fn();
        const unsubscribe = subscribeNotificationRowMutations(listener);
        try {
            const row: NotificationRow = {
                id: 'outside_window_store',
                type: 'message',
                version: 2,
                seen: false
            };
            const deferred = createDeferred<unknown>();
            commandMocks.markSeenBatch.mockReturnValueOnce(deferred.promise);
            const pending = markVrcNotificationRead(row);
            expect(listener).not.toHaveBeenCalled();
            deferred.resolve({
                failed: 0,
                lastError: '',
                items: [{ id: row.id, state: 'succeeded', effect: 'seen' }]
            });
            await pending;
            expect(listener).toHaveBeenCalledWith(
                expect.objectContaining({ kind: 'seen', ids: [row.id] })
            );
            listener.mockClear();
            notificationRepositoryMock.queryNotifications.mockResolvedValue([]);
            commandMocks.markSeenBatch.mockResolvedValueOnce({
                failed: 1,
                lastError: 'failure',
                items: [
                    {
                        id: row.id,
                        state: 'remoteFailed',
                        effect: 'seen',
                        message: 'failure'
                    }
                ]
            });
            await expect(markVrcNotificationRead(row)).resolves.toEqual({
                remoteFailed: true,
                message: 'failure'
            });
            expect(listener).toHaveBeenCalledWith(
                expect.objectContaining({ kind: 'seen', ids: [row.id] })
            );
            listener.mockClear();
            commandMocks.markSeenBatch.mockRejectedValueOnce(
                new Error('local commit failed')
            );
            await expect(markVrcNotificationRead(row)).rejects.toThrow(
                'local commit failed'
            );
            expect(listener).not.toHaveBeenCalled();
            const scope = captureNotificationScope()!;
            useRuntimeStore
                .getState()
                .setAuthBootstrap({ currentUserId: 'usr_other' });
            removeVrcNotification('old_id', scope);
            expect(listener).not.toHaveBeenCalled();
        } finally {
            unsubscribe();
        }
    });

    it('controls center source, preserves it for generic opening, and resets with session state', () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);
        expect(useVrcNotificationStore.getState().centerSource).toBe('vrchat');
        openVrcNotificationCenter('vrcc');
        expect(useVrcNotificationStore.getState()).toMatchObject({
            isCenterOpen: true,
            centerSource: 'vrcc'
        });
        setVrcNotificationCenterOpen(false);
        openVrcNotificationCenter();
        expect(useVrcNotificationStore.getState().centerSource).toBe('vrcc');
        useVrcNotificationStore.getState().setCenterSource('vrchat');
        expect(useVrcNotificationStore.getState().centerSource).toBe('vrchat');
        openVrcNotificationCenter('vrcc');
        resetVrcNotificationState();
        expect(useVrcNotificationStore.getState()).toMatchObject({
            isCenterOpen: false,
            centerSource: 'vrchat'
        });
    });

    it.each(['vrcc', 'vrchat', 'all', undefined] as const)(
        'isolates mark-all targets for source %s and keeps the default all',
        async (source) => {
            const rows: NotificationRow[] = [
                { id: 'chat', type: 'friendRequest', version: 1, seen: false },
                {
                    id: 'notice',
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    version: 2,
                    seen: false
                },
                {
                    id: 'note',
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    eventKind: 'gift',
                    version: 2,
                    seen: false
                },
                {
                    id: 'future',
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    eventKind: 'future',
                    version: 2,
                    seen: false
                },
                { id: 'invite', type: 'invite', version: 2, seen: false }
            ];
            rows.forEach((row) => upsertVrcNotification(row));
            notificationRepositoryMock.queryNotifications.mockImplementation(
                async () => useVrcNotificationStore.getState().rows
            );
            const listener = vi.fn();
            const unsubscribe = subscribeNotificationRowMutations(listener);
            try {
                await markAllVrcNotificationsSeen(source);
                const includesChat = source !== 'vrcc';
                const includesVrcc = source !== 'vrchat';
                const expectedIds = [
                    ...(includesChat ? ['chat', 'invite'] : []),
                    ...(includesVrcc ? ['notice', 'note', 'future'] : [])
                ];
                const items = commandMocks.markSeenBatch.mock.calls[0][0].items;
                expect(
                    items.map((item: { id: string }) => item.id).sort()
                ).toEqual(expectedIds.sort());
                for (const item of items) {
                    expect(item.location).toBe(
                        item.id === 'chat' || item.id === 'invite'
                            ? 'remote'
                            : 'local'
                    );
                }
                expect(
                    items.some(
                        (item: { id: string; type: string }) =>
                            item.id === 'invite' && item.type === 'invite'
                    )
                ).toBe(includesChat);
                expect(
                    notificationActionMocks.sendNotificationButtonResponse
                ).not.toHaveBeenCalled();
                expect(listener).toHaveBeenCalledWith(
                    expect.objectContaining({
                        kind: 'seen',
                        ids: expect.arrayContaining(expectedIds)
                    })
                );
                const state = useVrcNotificationStore.getState();
                expect(state.rows.find((row) => row.id === 'chat')?.seen).toBe(
                    includesChat
                );
                expect(state.rows.find((row) => row.id === 'note')?.seen).toBe(
                    includesVrcc
                );
            } finally {
                unsubscribe();
            }
        }
    );

    it('enables mark-all only for work in the selected source and keeps global locking', () => {
        const state = {
            unseenCount: 2,
            vrccUnseenCount: 2,
            pendingInviteCount: 0,
            unreadInviteCount: 0,
            recentDismissibleCount: 0,
            markAllSeenProgress: null
        };
        expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(true);
        expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(false);
        expect(selectCanMarkAllSeenForSource(state)).toBe(true);
        expect(selectCanMarkAllSeen(state)).toBe(true);
        expect(
            selectCanMarkAllSeenForSource(
                {
                    ...state,
                    unseenCount: 0,
                    vrccUnseenCount: 0,
                    unreadInviteCount: 1
                },
                'vrchat'
            )
        ).toBe(true);
        expect(
            selectCanMarkAllSeenForSource(
                {
                    ...state,
                    unseenCount: 0,
                    vrccUnseenCount: 0,
                    unreadInviteCount: 1
                },
                'vrcc'
            )
        ).toBe(false);
        expect(
            selectCanMarkAllSeenForSource(
                {
                    ...state,
                    markAllSeenProgress: {
                        total: 1,
                        done: 0,
                        activeId: '',
                        queuedIds: []
                    }
                },
                'vrcc'
            )
        ).toBe(false);
    });

    it.each([
        ['friendRequest', 1, 'seen'],
        ['inviteResponse', 2, 'seen'],
        ['invite', 1, 'expired'],
        ['requestInvite', 1, 'expired']
    ] as const)(
        'retries local-first %s failures with a second read IPC through bulk and single paths',
        async (type, version, effect) => {
            const row: NotificationRow = {
                id: 'retry_read',
                type,
                version,
                seen: false
            };

            upsertVrcNotification(row);
            const failure = {
                total: 1,
                succeeded: 0,
                failed: 1,
                items: [
                    {
                        id: row.id,
                        state: 'remoteFailed',
                        effect,
                        message: 'HTTP 500'
                    }
                ],
                lastError: 'HTTP 500'
            };
            commandMocks.markSeenBatch.mockResolvedValueOnce(failure);
            await expect(
                markAllVrcNotificationsSeen('vrchat')
            ).resolves.toEqual({
                failedCount: 1
            });
            let state = useVrcNotificationStore.getState();
            expect(state.rows[0]).toMatchObject({
                seen: true,
                ...(effect === 'expired' ? { expired: true } : {})
            });
            expect(state.unseenCount).toBe(0);
            expect(state.unreadInviteCount).toBe(0);
            expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(true);
            expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
            expect(selectCanMarkAllSeen(state)).toBe(true);

            // Retry is derived from failed IDs, not progress.queuedIds (already null).
            expect(state.markAllSeenProgress).toBeNull();
            await expect(
                markAllVrcNotificationsSeen('vrchat')
            ).resolves.toEqual({
                failedCount: 0
            });
            expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(2);
            expect(commandMocks.markSeenBatch.mock.calls[1][0]).toEqual(
                commandMocks.markSeenBatch.mock.calls[0][0]
            );
            expect(
                useVrcNotificationStore.getState().markAllSeenFailedIds
            ).toEqual([]);
            expect(
                selectCanMarkAllSeen(useVrcNotificationStore.getState())
            ).toBe(false);

            // A single-row retry must accept the actual already-read/expired store row.
            useVrcNotificationStore.setState({
                markAllSeenFailedIds: [row.id!]
            });
            commandMocks.markSeenBatch.mockResolvedValueOnce(failure);
            await expect(
                markVrcNotificationRead(
                    useVrcNotificationStore.getState().rows[0]
                )
            ).resolves.toEqual({ remoteFailed: true, message: 'HTTP 500' });
            state = useVrcNotificationStore.getState();
            expect(state.markAllSeenFailedIds).toEqual([row.id]);
            await expect(
                markVrcNotificationRead(state.rows[0])
            ).resolves.toEqual({ remoteFailed: false, message: '' });
            expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(4);
            expect(commandMocks.markSeenBatch.mock.calls[3][0]).toEqual(
                commandMocks.markSeenBatch.mock.calls[0][0]
            );
            expect(
                useVrcNotificationStore.getState().markAllSeenFailedIds
            ).toEqual([]);
            expect(
                notificationActionMocks.sendNotificationButtonResponse
            ).not.toHaveBeenCalled();
        }
    );

    it('preserves other-source failures at retry start and finish and locks both sources', async () => {
        upsertVrcNotification({
            id: 'chat_failed',
            type: 'inviteResponse',
            version: 2,
            seen: true
        });
        upsertVrcNotification({
            id: 'vrcc_failed',
            source: 'vrcc',
            type: 'vrcc.notice',
            version: 2,
            seen: true
        });
        useVrcNotificationStore.setState({
            markAllSeenFailedIds: ['chat_failed', 'vrcc_failed']
        });
        const deferred = createDeferred<unknown>();
        commandMocks.markSeenBatch.mockReturnValueOnce(deferred.promise);
        const retry = markAllVrcNotificationsSeen('vrchat');
        let state = useVrcNotificationStore.getState();
        expect(state.markAllSeenFailedIds).toEqual(['vrcc_failed']);
        expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
        expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(false);
        expect(selectCanMarkAllSeen(state)).toBe(false);
        await expect(markAllVrcNotificationsSeen('vrcc')).resolves.toEqual({
            failedCount: 0
        });
        expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(1);
        expect(
            commandMocks.markSeenBatch.mock.calls[0][0].items.map(
                (item: { id: string }) => item.id
            )
        ).toEqual(['chat_failed']);
        deferred.resolve({
            items: [
                {
                    id: 'chat_failed',
                    state: 'remoteFailed',
                    effect: 'seen',
                    message: 'retry failed'
                }
            ]
        });
        await expect(retry).resolves.toEqual({ failedCount: 1 });
        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            ['vrcc_failed', 'chat_failed']
        );
        await markAllVrcNotificationsSeen('vrcc');
        state = useVrcNotificationStore.getState();
        expect(
            commandMocks.markSeenBatch.mock.calls[1][0].items.map(
                (item: { id: string }) => item.id
            )
        ).toEqual(['vrcc_failed']);
        expect(state.markAllSeenFailedIds).toEqual(['chat_failed']);
        expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
        expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(true);
        await markAllVrcNotificationsSeen('vrchat');
        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            []
        );
    });

    it('retries failed dismissal fallback with read IPC without resending a business dismiss', async () => {
        const row: NotificationRow = {
            id: 'dismiss_retry',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            responses: [{ type: 'delete', icon: 'check', text: 'Dismiss' }]
        };

        upsertVrcNotification(row);
        notificationActionMocks.sendNotificationButtonResponse.mockRejectedValueOnce(
            new Error('dismiss failed')
        );
        commandMocks.markSeenBatch.mockResolvedValueOnce({
            items: [
                {
                    id: row.id,
                    state: 'remoteFailed',
                    effect: 'seen',
                    message: 'read failed'
                }
            ]
        });
        notificationRepositoryMock.queryNotifications.mockImplementation(
            async () => useVrcNotificationStore.getState().rows
        );
        await expect(markAllVrcNotificationsSeen('vrchat')).resolves.toEqual({
            failedCount: 1
        });
        expect(useVrcNotificationStore.getState().rows[0].seen).toBe(true);
        // Even a refreshed unread row with responses must retry read, never business dismiss.
        upsertVrcNotification(row);
        await expect(markAllVrcNotificationsSeen('vrchat')).resolves.toEqual({
            failedCount: 0
        });
        expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(2);
        expect(commandMocks.markSeenBatch.mock.calls[1][0]).toEqual(
            commandMocks.markSeenBatch.mock.calls[0][0]
        );
        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledTimes(1);
        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            []
        );
        expect(useVrcNotificationStore.getState().rows[0].seen).toBe(true);
    });

    it.each(['bulk', 'single'] as const)(
        'retains existing failed IDs when the %s retry IPC rejects',
        async (path) => {
            const row: NotificationRow = {
                id: 'ipc_retry',
                type: 'invite',
                version: 1,
                seen: true,
                expired: true
            };
            upsertVrcNotification(row);
            upsertVrcNotification({
                id: 'other_failure',
                source: 'vrcc',
                type: 'vrcc.notice',
                version: 2,
                seen: true
            });
            useVrcNotificationStore.setState({
                markAllSeenFailedIds: ['ipc_retry', 'other_failure']
            });
            notificationRepositoryMock.queryNotifications.mockImplementation(
                async () => useVrcNotificationStore.getState().rows
            );
            commandMocks.markSeenBatch.mockRejectedValueOnce(
                new Error('IPC retry failed')
            );
            await expect(
                path === 'bulk'
                    ? markAllVrcNotificationsSeen('vrchat')
                    : markVrcNotificationRead(row)
            ).rejects.toThrow('IPC retry failed');
            const state = useVrcNotificationStore.getState();
            expect(state.markAllSeenFailedIds.sort()).toEqual([
                'ipc_retry',
                'other_failure'
            ]);
            expect(state.markAllSeenProgress).toBeNull();
            expect(
                state.rows.find((entry) => entry.id === row.id)
            ).toMatchObject({ seen: true, expired: true });
            expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(true);
            await markAllVrcNotificationsSeen('vrchat');
            expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(2);
            expect(
                useVrcNotificationStore.getState().markAllSeenFailedIds
            ).toEqual(['other_failure']);
        }
    );

    it('applies v1 invite expiration optimistically on an already-expired failed retry', async () => {
        upsertVrcNotification({
            id: 'expired_retry',
            type: 'invite',
            version: 1,
            seen: false,
            expired: true
        });
        useVrcNotificationStore.setState({
            markAllSeenFailedIds: ['expired_retry']
        });
        const deferred = createDeferred<unknown>();
        commandMocks.markSeenBatch.mockReturnValueOnce(deferred.promise);
        const retry = markAllVrcNotificationsSeen('vrchat');
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            seen: true,
            expired: true,
            expiresAt: expect.any(String)
        });
        deferred.resolve({
            items: [
                { id: 'expired_retry', state: 'succeeded', effect: 'expired' }
            ]
        });
        await retry;
    });

    async function loadRowsAtCap() {
        notificationRepositoryMock.queryNotifications.mockResolvedValue(
            Array.from({ length: 2000 }, (_, index) => ({
                id: `notif_${index}`,
                type: 'inviteResponse',
                version: 2,
                seen: true,
                created_at: new Date(1700000000000 + index).toISOString()
            }))
        );
        await loadVrcNotificationsForCurrentUser();
        expect(useVrcNotificationStore.getState().rows).toHaveLength(2000);
    }

    it('caps live upserts so a long session cannot grow rows without bound', async () => {
        await loadRowsAtCap();
        for (let index = 2000; index < 2050; index += 1) {
            upsertVrcNotification({
                id: `notif_${index}`,
                type: 'inviteResponse',
                version: 2,
                seen: true,
                created_at: new Date(1700000000000 + index).toISOString()
            });
        }

        const { rows } = useVrcNotificationStore.getState();
        expect(rows).toHaveLength(2000);
        expect(rows[0].id).toBe('notif_2049');
        expect(rows.some((row) => row.id === 'notif_0')).toBe(false);
    });

    it('keeps an upserted notification even when it sorts past the cap', async () => {
        await loadRowsAtCap();

        upsertVrcNotification({
            id: 'notif_backfill',
            type: 'inviteResponse',
            version: 2,
            seen: true
        });

        const { rows } = useVrcNotificationStore.getState();
        expect(rows).toHaveLength(2000);
        expect(rows.some((row) => row.id === 'notif_backfill')).toBe(true);
        expect(rows.some((row) => row.id === 'notif_0')).toBe(false);
    });

    function pagedRows(prefix: string, start: number, count: number) {
        return Array.from({ length: count }, (_, index) => ({
            id: `${prefix}_${start + index}`,
            type: 'inviteResponse',
            version: 2,
            seen: true,
            createdAt: new Date(
                1800000000000 - (start + index) * 1000
            ).toISOString()
        }));
    }

    it('reloads as deep as the reader scrolled and restarts from the top on entry', async () => {
        const firstPage = pagedRows('notif', 0, 500);
        notificationRepositoryMock.queryNotifications.mockResolvedValueOnce(
            firstPage
        );
        await loadVrcNotificationsForCurrentUser();
        expect(useVrcNotificationStore.getState().olderCursor).toEqual({
            createdAt: firstPage[499].createdAt,
            id: 'notif_499'
        });

        notificationRepositoryMock.queryNotifications.mockResolvedValueOnce(
            pagedRows('notif', 500, 100)
        );
        await loadOlderVrcNotificationsForCurrentUser();
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenLastCalledWith({
            userId: 'usr_me',
            before: { createdAt: firstPage[499].createdAt, id: 'notif_499' },
            limit: 100
        });
        expect(useVrcNotificationStore.getState().rows).toHaveLength(600);

        notificationRepositoryMock.queryNotifications.mockResolvedValueOnce(
            pagedRows('notif', 0, 600)
        );
        await loadVrcNotificationsForCurrentUser();
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenLastCalledWith({ userId: 'usr_me', limit: 600 });

        notificationRepositoryMock.queryNotifications.mockResolvedValueOnce(
            pagedRows('notif', 0, 500)
        );
        await loadVrcNotificationsForCurrentUser({ fromTop: true });
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenLastCalledWith({ userId: 'usr_me', limit: 500 });
        expect(useVrcNotificationStore.getState().rows).toHaveLength(500);
    });

    it('keeps unchanged row objects when a reload returns the same data', async () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValueOnce(
            pagedRows('notif', 0, 2)
        );
        await loadVrcNotificationsForCurrentUser();
        const [first, second] = useVrcNotificationStore.getState().rows;

        const reloaded = pagedRows('notif', 0, 2);
        reloaded[1] = { ...reloaded[1], seen: false };
        notificationRepositoryMock.queryNotifications.mockResolvedValueOnce(
            reloaded
        );
        await loadVrcNotificationsForCurrentUser();

        const rows = useVrcNotificationStore.getState().rows;
        expect(rows[0]).toBe(first);
        expect(rows[1]).not.toBe(second);
        expect(rows[1].seen).toBe(false);
    });

    it('never truncates a list that was loaded from the database', async () => {
        const loaded = Array.from({ length: 2400 }, (_, index) => ({
            id: `notif_loaded_${index}`,
            type: 'inviteResponse',
            version: 2,
            seen: true,
            created_at: new Date(1700000000000 + index).toISOString()
        }));
        notificationRepositoryMock.queryNotifications.mockResolvedValue(loaded);

        await loadVrcNotificationsForCurrentUser();
        expect(useVrcNotificationStore.getState().rows).toHaveLength(2400);

        upsertVrcNotification({
            id: 'notif_live',
            type: 'inviteResponse',
            version: 2,
            seen: true,
            created_at: new Date(1800000000000).toISOString()
        });

        const { rows } = useVrcNotificationStore.getState();
        expect(rows).toHaveLength(2400);
        expect(rows[0].id).toBe('notif_live');
    });

    it('ignores a previous account load that finishes after the new account', async () => {
        const previousLoad = createDeferred<NotificationRow[]>();
        notificationRepositoryMock.queryNotifications
            .mockReturnValueOnce(previousLoad.promise)
            .mockResolvedValueOnce([
                {
                    id: 'notif_current_account',
                    type: 'inviteResponse',
                    version: 2,
                    seen: false,
                    created_at: '2026-08-16T01:00:00.000Z'
                }
            ]);

        const previousLoadPromise = loadVrcNotificationsForCurrentUser();
        resetVrcNotificationState();
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_other',
            currentUserEndpoint: 'https://api.example.test/api/1'
        });
        await loadVrcNotificationsForCurrentUser();

        previousLoad.resolve([
            {
                id: 'notif_previous_account',
                type: 'inviteResponse',
                version: 2,
                seen: true,
                created_at: '2026-08-16T02:00:00.000Z'
            }
        ]);
        await previousLoadPromise;

        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [expect.objectContaining({ id: 'notif_current_account' })],
            unseenCount: 1,
            loadStatus: 'ready'
        });
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenCalledWith({ userId: 'usr_me', limit: 500 });
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenCalledWith({ userId: 'usr_other', limit: 500 });
    });

    it('preserves a realtime notification received while persisted rows load', async () => {
        const persistedRows = createDeferred<NotificationRow[]>();
        notificationRepositoryMock.queryNotifications.mockReturnValueOnce(
            persistedRows.promise
        );
        const load = loadVrcNotificationsForCurrentUser();
        upsertVrcNotification({
            id: 'notif_live',
            type: 'invite',
            version: 2,
            seen: false,
            created_at: '2026-09-01T00:01:00.000Z',
            message: 'Live update'
        });

        persistedRows.resolve([
            {
                id: 'notif_live',
                type: 'invite',
                version: 2,
                seen: true,
                created_at: '2026-09-01T00:00:30.000Z',
                senderUsername: 'Persisted Sender'
            },
            {
                id: 'notif_persisted',
                type: 'friendRequest',
                version: 1,
                seen: false,
                created_at: '2026-09-01T00:00:00.000Z'
            }
        ]);
        await load;

        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [
                expect.objectContaining({
                    id: 'notif_live',
                    seen: false,
                    message: 'Live update',
                    senderUsername: 'Persisted Sender'
                }),
                expect.objectContaining({ id: 'notif_persisted' })
            ],
            unseenCount: 2,
            loadStatus: 'ready'
        });
    });

    it('preserves a realtime notification when the concurrent persisted load fails', async () => {
        const persistedRows = createDeferred<NotificationRow[]>();
        notificationRepositoryMock.queryNotifications.mockReturnValueOnce(
            persistedRows.promise
        );
        const load = loadVrcNotificationsForCurrentUser();
        upsertVrcNotification({
            id: 'notif_live',
            type: 'invite',
            version: 2,
            seen: false,
            created_at: '2026-09-01T00:01:00.000Z'
        });

        persistedRows.reject(new Error('query failed'));
        await expect(load).rejects.toThrow('query failed');

        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [expect.objectContaining({ id: 'notif_live' })],
            unseenCount: 1,
            loadStatus: 'error',
            detail: 'query failed'
        });
    });

    it('ignores a refresh error from a previous account', async () => {
        const previousSync = createDeferred<{
            v1Count: number;
            v2Count: number;
            hiddenFriendRequestCount: number;
            truncated: boolean;
        }>();
        commandMocks.sync.mockReturnValueOnce(previousSync.promise);

        const previousRefreshPromise = refreshVrcNotificationsForCurrentUser();
        resetVrcNotificationState();
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_other',
            currentUserEndpoint: 'https://api.example.test/api/1'
        });
        upsertVrcNotification({
            id: 'notif_current_account',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: '2026-08-16T02:00:00.000Z'
        });

        previousSync.reject(new Error('Previous account sync failed'));
        await expect(previousRefreshPromise).resolves.toEqual([]);

        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [expect.objectContaining({ id: 'notif_current_account' })],
            unseenCount: 1,
            loadStatus: 'idle',
            detail: ''
        });
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
    });

    it('marks old v1 friend requests seen after mark-all-seen', async () => {
        const friendRequest = {
            id: 'notif_friend_request',
            type: 'friendRequest',
            version: 1,
            seen: false,
            created_at: '2020-01-01T00:00:00.000Z'
        };
        upsertVrcNotification(friendRequest);

        await markAllVrcNotificationsSeen();

        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: 'notif_friend_request',
            seen: true
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_friend_request',
                    version: 1,
                    type: 'friendRequest',
                    location: 'remote'
                }
            ]
        });
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
    });

    it('marks a v1 friend request seen', async () => {
        const friendRequest = {
            id: 'notif_friend_request',
            type: 'friendRequest',
            version: 1,
            seen: false,
            created_at: '2020-01-01T00:00:00.000Z'
        };
        upsertVrcNotification(friendRequest);

        await expect(markVrcNotificationRead(friendRequest)).resolves.toEqual({
            remoteFailed: false,
            message: ''
        });

        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_friend_request',
                    version: 1,
                    type: 'friendRequest',
                    location: 'remote'
                }
            ]
        });
        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: 'notif_friend_request',
            seen: true
        });
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
    });

    it('keeps a v1 friend request read locally when VRChat rejects mark-all-seen', async () => {
        const friendRequest = {
            id: 'notif_friend_request',
            type: 'friendRequest',
            version: 1,
            seen: false,
            created_at: '2020-01-01T00:00:00.000Z'
        };
        commandMocks.markSeenBatch.mockResolvedValue({
            total: 1,
            succeeded: 0,
            failed: 1,
            items: [
                {
                    id: friendRequest.id,
                    state: 'remoteFailed',
                    effect: 'seen',
                    attempts: 4,
                    message: 'Too many requests'
                }
            ],
            lastError: 'Too many requests'
        });
        upsertVrcNotification(friendRequest);

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 1
        });

        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: friendRequest.id,
                    version: 1,
                    type: 'friendRequest',
                    location: 'remote'
                }
            ]
        });
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: friendRequest.id,
            seen: true
        });
        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(
            selectMarkAllSeenRowState(
                useVrcNotificationStore.getState(),
                friendRequest.id
            )
        ).toBe('failed');
    });

    it('keeps a single read local and flags the row when VRChat rejects it', async () => {
        const boop = {
            id: 'notif_boop',
            type: 'boop',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        commandMocks.markSeenBatch.mockResolvedValue({
            total: 1,
            succeeded: 0,
            failed: 1,
            items: [
                {
                    id: boop.id,
                    state: 'remoteFailed',
                    effect: 'seen',
                    attempts: 1,
                    message: 'HTTP 500'
                }
            ],
            lastError: 'HTTP 500'
        });
        upsertVrcNotification(boop);

        await expect(markVrcNotificationRead(boop)).resolves.toEqual({
            remoteFailed: true,
            message: 'HTTP 500'
        });

        const state = useVrcNotificationStore.getState();
        expect(state.rows[0]).toMatchObject({ id: boop.id, seen: true });
        expect(state.unseenCount).toBe(0);
        expect(selectMarkAllSeenRowState(state, boop.id)).toBe('failed');
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
    });

    it('marks a v1 invite read and expired and clears its unread count', async () => {
        const invite = {
            id: 'notif_invite',
            type: 'invite',
            version: 1,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(invite);
        expect(useVrcNotificationStore.getState().unreadInviteCount).toBe(1);

        await markVrcNotificationRead(invite);

        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_invite',
                    version: 1,
                    type: 'invite',
                    location: 'remote'
                }
            ]
        });
        const state = useVrcNotificationStore.getState();
        expect(state.unreadInviteCount).toBe(0);
        expect(state.rows[0]).toMatchObject({
            id: 'notif_invite',
            seen: true,
            expired: true
        });
        expect(state.categories.friend.recent).toEqual([]);
    });

    it('keeps every row read locally when part of mark-all-seen fails remotely', async () => {
        const friendRequest = {
            id: 'notif_friend_request',
            type: 'friendRequest',
            version: 1,
            seen: false,
            created_at: '2020-01-01T00:00:00.000Z'
        };
        const failedNotification = {
            id: 'notif_failed',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: '2020-01-01T00:00:01.000Z'
        };
        commandMocks.markSeenBatch.mockResolvedValue({
            total: 2,
            succeeded: 1,
            failed: 1,
            items: [
                {
                    id: friendRequest.id,
                    state: 'succeeded',
                    effect: 'seen',
                    attempts: 1,
                    message: ''
                },
                {
                    id: failedNotification.id,
                    state: 'remoteFailed',
                    effect: 'seen',
                    attempts: 4,
                    message: 'Too many requests'
                }
            ],
            lastError: 'Too many requests'
        });
        upsertVrcNotification(friendRequest);
        upsertVrcNotification(failedNotification);

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 1
        });

        expect(
            useVrcNotificationStore
                .getState()
                .rows.find((row) => row.id === friendRequest.id)
        ).toMatchObject({ seen: true });
        expect(
            useVrcNotificationStore
                .getState()
                .rows.find((row) => row.id === failedNotification.id)
        ).toMatchObject({ seen: true });
        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
    });

    it('excludes expired friend requests from the notification center', () => {
        upsertVrcNotification({
            id: 'notif_expired_friend_request',
            type: 'friendRequest',
            version: 1,
            seen: false,
            expired: true,
            created_at: '2020-01-01T00:00:00.000Z'
        });

        const state = useVrcNotificationStore.getState();
        expect(state.unseenCount).toBe(0);
        expect(state.categories.friend).toEqual({
            unseen: [],
            recent: []
        });
    });

    it('syncs remote notifications before loading persisted rows', async () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            {
                id: 'notif_offline',
                type: 'invite',
                version: 1,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await refreshVrcNotificationsForCurrentUser();

        expect(commandMocks.sync).toHaveBeenCalledTimes(1);
        expect(commandMocks.sync.mock.invocationCallOrder[0]).toBeLessThan(
            notificationRepositoryMock.queryNotifications.mock
                .invocationCallOrder[0]
        );
        expect(useVrcNotificationStore.getState().rows[0]?.id).toBe(
            'notif_offline'
        );
    });

    it('keeps local rows available when remote sync fails', async () => {
        commandMocks.sync.mockRejectedValue(new Error('Network unavailable'));
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            {
                id: 'notif_local',
                type: 'invite',
                version: 1,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await expect(refreshVrcNotificationsForCurrentUser()).rejects.toThrow(
            'Network unavailable'
        );

        expect(useVrcNotificationStore.getState().rows[0]?.id).toBe(
            'notif_local'
        );
        expect(useVrcNotificationStore.getState()).toMatchObject({
            loadStatus: 'error',
            detail: 'Network unavailable'
        });
    });

    describe('星遇通知本地已读', () => {
        it.each(['single', 'all'])(
            'marks read through the %s path without remote routing',
            async (path) => {
                const notification = {
                    id: 'notif_vrcc_local',
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    eventKind: 'gift',
                    version: 2,
                    seen: false,
                    created_at: '2020-01-01T00:00:00.000Z'
                };
                upsertVrcNotification(notification);

                if (path === 'single') {
                    await markVrcNotificationRead(notification);
                } else {
                    await markAllVrcNotificationsSeen();
                }

                expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(1);
                expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
                    items: [
                        {
                            id: notification.id,
                            version: 2,
                            type: 'vrcc.notice',
                            location: 'local'
                        }
                    ]
                });
                expect(
                    useVrcNotificationStore.getState().rows[0]
                ).toMatchObject({
                    id: notification.id,
                    seen: true
                });
                expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
                expect(
                    notificationActionMocks.sendNotificationButtonResponse
                ).not.toHaveBeenCalled();
            }
        );
    });

    it('marks system v2 notifications read after mark-all-seen', async () => {
        const systemNotification = {
            id: 'notif_system',
            type: 'event.announcement',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(systemNotification);

        await markAllVrcNotificationsSeen();

        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: 'notif_system',
            seen: true
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_system',
                    version: 2,
                    type: 'event.announcement',
                    location: 'local'
                }
            ]
        });
    });

    it('dismisses notifications that offer a dismiss response on mark-all-seen', async () => {
        const dismissResponse = {
            type: 'delete',
            icon: 'check',
            text: 'Acknowledge and dismiss this notification'
        };
        const announcement = {
            id: 'notif_announcement',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses: [dismissResponse],
            created_at: new Date().toISOString()
        };
        const plain = {
            id: 'notif_plain',
            type: 'event.announcement',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(announcement);
        upsertVrcNotification(plain);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);

        await markAllVrcNotificationsSeen();

        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledTimes(1);
        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledWith({
            currentUserId: 'usr_me',
            notification: expect.objectContaining({
                id: 'notif_announcement'
            }),
            response: dismissResponse
        });
        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_plain',
                    version: 2,
                    type: 'event.announcement',
                    location: 'local'
                }
            ]
        });
    });

    it('marks only unread invites read on VRChat during mark-all-seen', async () => {
        const invite = {
            id: 'notif_invite',
            type: 'invite',
            seen: false,
            created_at: new Date().toISOString()
        };
        const requestInvite = {
            id: 'notif_request_invite',
            type: 'requestInvite',
            seen: false,
            created_at: new Date().toISOString()
        };
        const readInvite = { ...invite, id: 'notif_read_invite', seen: true };
        const expiredInvite = {
            id: 'notif_expired_invite',
            type: 'invite',
            seen: true,
            expired: true,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(invite);
        upsertVrcNotification(requestInvite);
        upsertVrcNotification(readInvite);
        upsertVrcNotification(expiredInvite);
        expect(useVrcNotificationStore.getState()).toMatchObject({
            unseenCount: 0,
            unreadInviteCount: 2
        });

        await markAllVrcNotificationsSeen();

        expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(1);
        expect(
            commandMocks.markSeenBatch.mock.calls[0][0].items
                .map((item: { id: string }) => item.id)
                .sort()
        ).toEqual(['notif_invite', 'notif_request_invite']);
        const state = useVrcNotificationStore.getState();
        expect(state.unreadInviteCount).toBe(0);
        expect(state.rows.find((row) => row.id === readInvite.id)).toEqual(
            readInvite
        );
        expect(selectCanMarkAllSeen(state)).toBe(false);
    });

    it('clears local group changes from the drawer on mark-all-seen but keeps them in the list', async () => {
        const groupChange = {
            id: 'groupChange:grp_1:2026-10-30T00:00:00Z',
            type: 'groupChange',
            version: 1,
            seen: true,
            responses: [],
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(groupChange);
        expect(
            useVrcNotificationStore.getState().categories.group.recent
        ).toHaveLength(1);
        expect(selectCanMarkAllSeen(useVrcNotificationStore.getState())).toBe(
            true
        );

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 0
        });

        expect(commandMocks.markSeenBatch).not.toHaveBeenCalled();
        let state = useVrcNotificationStore.getState();
        expect(state.categories.group.recent).toEqual([]);
        expect(state.rows.map((row) => row.id)).toEqual([groupChange.id]);
        expect(selectCanMarkAllSeen(state)).toBe(false);

        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            groupChange
        ]);
        await loadVrcNotificationsForCurrentUser();

        state = useVrcNotificationStore.getState();
        expect(state.rows.map((row) => row.id)).toEqual([groupChange.id]);
        expect(state.categories.group.recent).toEqual([]);
    });

    it('clears a single local group change from the drawer', () => {
        const createdAt = new Date().toISOString();
        upsertVrcNotification({
            id: 'groupChange:grp_1:a',
            type: 'groupChange',
            seen: true,
            created_at: createdAt
        });
        upsertVrcNotification({
            id: 'groupChange:grp_2:b',
            type: 'groupChange',
            seen: true,
            created_at: createdAt
        });

        hideVrcNotificationsFromDrawer('groupChange:grp_1:a');

        expect(
            useVrcNotificationStore
                .getState()
                .categories.group.recent.map((row) => row.id)
        ).toEqual(['groupChange:grp_2:b']);
    });

    it('keeps mark-all enabled for a read dismissible boop hidden from the drawer', () => {
        upsertVrcNotification({
            id: 'notif_read_dismissible_boop',
            type: 'boop',
            version: 2,
            seen: true,
            responses: [{ type: 'delete', data: '' }],
            created_at: new Date().toISOString()
        });

        const state = useVrcNotificationStore.getState();
        expect(state.categories.friend.recent).toEqual([]);
        expect(selectCanMarkAllSeen(state)).toBe(true);
    });

    it('keeps read pending actions in the list but out of the drawer', async () => {
        const readBoop = {
            id: 'notif_read_boop',
            type: 'boop',
            version: 2,
            seen: true,
            responses: [],
            created_at: new Date().toISOString()
        };
        const groupInvite = {
            id: 'notif_group_invite',
            type: 'group.invite',
            version: 2,
            seen: false,
            responses: [
                { type: 'accept', data: 'grp_a' },
                { type: 'decline', data: 'grp_a' },
                { type: 'block', data: 'grp_a' }
            ],
            created_at: new Date().toISOString()
        };
        const friendRequest = {
            id: 'notif_friend_request_recent',
            type: 'friendRequest',
            version: 1,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(groupInvite);
        upsertVrcNotification(friendRequest);
        upsertVrcNotification(readBoop);

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 0
        });

        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).not.toHaveBeenCalled();
        const state = useVrcNotificationStore.getState();
        for (const id of [groupInvite.id, friendRequest.id]) {
            const row = state.rows.find((entry) => entry.id === id);
            expect(row).toMatchObject({ seen: true });
            expect(row?.expired).toBeUndefined();
        }
        expect(state.unseenCount).toBe(0);
        expect(state.categories.group).toEqual({ unseen: [], recent: [] });
        expect(state.categories.friend).toEqual({ unseen: [], recent: [] });
    });

    it('marks non-system v2 notifications read after mark-all-seen', async () => {
        const activityNotification = {
            id: 'notif_activity',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(activityNotification);

        await markAllVrcNotificationsSeen();

        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: 'notif_activity',
            seen: true
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_activity',
                    version: 2,
                    type: 'inviteResponse',
                    location: 'remote'
                }
            ]
        });
    });

    it('routes system reads locally and activity reads remotely in one batch', async () => {
        const systemNotification = {
            id: 'notif_group_announcement',
            type: 'group.announcement',
            version: 2,
            seen: false,
            created_at: '2020-01-01T00:00:00.000Z'
        };
        const activityNotification = {
            id: 'notif_activity',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: '2020-01-01T00:00:00.000Z'
        };
        upsertVrcNotification(systemNotification);
        upsertVrcNotification(activityNotification);

        await markAllVrcNotificationsSeen();

        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: 'notif_group_announcement',
                    version: 2,
                    type: 'group.announcement',
                    location: 'local'
                },
                {
                    id: 'notif_activity',
                    version: 2,
                    type: 'inviteResponse',
                    location: 'remote'
                }
            ]
        });
    });

    it('keeps notifications read locally and reports the failure when the server call fails', async () => {
        const activityNotification = {
            id: 'notif_failing',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        commandMocks.markSeenBatch.mockResolvedValue({
            total: 1,
            succeeded: 0,
            failed: 1,
            items: [
                {
                    id: 'notif_failing',
                    state: 'remoteFailed',
                    effect: 'seen',
                    attempts: 4,
                    message: 'Too many requests'
                }
            ],
            lastError: 'Too many requests'
        });

        upsertVrcNotification(activityNotification);

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 1
        });

        expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(1);
        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(
            selectMarkAllSeenRowState(
                useVrcNotificationStore.getState(),
                'notif_failing'
            )
        ).toBe('failed');
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: 'notif_failing',
            seen: true
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
    });

    it('reloads the persisted unread state when the batch command rejects', async () => {
        const notification = {
            id: 'notif_transport_failure',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        commandMocks.markSeenBatch.mockRejectedValue(new Error('IPC failed'));
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            notification
        ]);
        upsertVrcNotification(notification);

        await expect(markAllVrcNotificationsSeen()).rejects.toThrow(
            'IPC failed'
        );

        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenCalled();
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: notification.id,
            seen: false
        });
        expect(useVrcNotificationStore.getState().unseenCount).toBe(1);
    });

    it('marks plain notifications seen before dismissing the rest one by one', async () => {
        const dismissResponse = {
            type: 'delete',
            icon: 'check',
            text: 'Acknowledge and dismiss this notification'
        };
        const first = {
            id: 'notif_dismiss_first',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses: [dismissResponse],
            created_at: new Date().toISOString()
        };
        const second = {
            id: 'notif_dismiss_second',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses: [dismissResponse],
            created_at: new Date().toISOString()
        };
        const plain = {
            id: 'notif_plain',
            type: 'event.announcement',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(first);
        upsertVrcNotification(second);
        upsertVrcNotification(plain);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);
        const dismissCalls: Deferred<void>[] = [];
        notificationActionMocks.sendNotificationButtonResponse.mockImplementation(
            () => {
                const deferred = createDeferred<void>();
                dismissCalls.push(deferred);
                return deferred.promise;
            }
        );

        const marking = markAllVrcNotificationsSeen();
        await vi.waitFor(() => expect(dismissCalls).toHaveLength(1));

        const activeId =
            notificationActionMocks.sendNotificationButtonResponse.mock
                .calls[0][0].notification.id;
        const queuedId = activeId === first.id ? second.id : first.id;
        let state = useVrcNotificationStore.getState();
        expect(state.markAllSeenProgress).toEqual({
            total: 3,
            done: 1,
            activeId,
            queuedIds: [queuedId]
        });
        expect(state.rows.find((row) => row.id === plain.id)).toMatchObject({
            seen: true
        });
        expect(selectMarkAllSeenRowState(state, activeId)).toBe('active');
        expect(selectMarkAllSeenRowState(state, queuedId)).toBe('queued');
        expect(selectCanMarkAllSeen(state)).toBe(false);

        dismissCalls[0].resolve();
        await vi.waitFor(() => expect(dismissCalls).toHaveLength(2));
        state = useVrcNotificationStore.getState();
        expect(state.markAllSeenProgress).toMatchObject({
            done: 2,
            activeId: queuedId,
            queuedIds: []
        });
        expect(state.unseenCount).toBe(1);

        dismissCalls[1].resolve();
        await expect(marking).resolves.toEqual({ failedCount: 0 });
        expect(useVrcNotificationStore.getState().markAllSeenProgress).toBe(
            null
        );
    });

    it('dismisses recent seen notifications that still offer a dismiss response', async () => {
        const dismissResponse = {
            type: 'delete',
            icon: 'check',
            text: 'Acknowledge and dismiss this notification'
        };
        const recentSeen = {
            id: 'notif_recent_seen',
            type: 'group.announcement',
            version: 2,
            seen: true,
            responses: [dismissResponse],
            created_at: new Date().toISOString()
        };
        const oldSeen = {
            ...recentSeen,
            id: 'notif_old_seen',
            created_at: '2020-01-01T00:00:00.000Z'
        };
        const recentWithoutDismiss = {
            id: 'notif_recent_plain',
            type: 'group.announcement',
            version: 2,
            seen: true,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(recentSeen);
        upsertVrcNotification(oldSeen);
        upsertVrcNotification(recentWithoutDismiss);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);
        expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
        expect(selectCanMarkAllSeen(useVrcNotificationStore.getState())).toBe(
            true
        );

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 0
        });

        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledTimes(1);
        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledWith(
            expect.objectContaining({
                notification: expect.objectContaining({ id: recentSeen.id }),
                response: dismissResponse
            })
        );
        expect(commandMocks.markSeenBatch).not.toHaveBeenCalled();
    });

    it('reports a failed dismissal of a seen notification without marking it read', async () => {
        const recentSeen = {
            id: 'notif_recent_seen',
            type: 'group.announcement',
            version: 2,
            seen: true,
            responses: [{ type: 'delete', icon: 'check', text: 'Dismiss' }],
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(recentSeen);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            recentSeen
        ]);
        notificationActionMocks.sendNotificationButtonResponse.mockRejectedValue(
            new Error('Too many requests')
        );

        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 1
        });

        expect(commandMocks.markSeenBatch).not.toHaveBeenCalled();
        expect(
            selectMarkAllSeenRowState(
                useVrcNotificationStore.getState(),
                recentSeen.id
            )
        ).toBe('failed');
        notificationActionMocks.sendNotificationButtonResponse.mockResolvedValue(
            undefined
        );
        await expect(markAllVrcNotificationsSeen('vrchat')).resolves.toEqual({
            failedCount: 0
        });
        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledTimes(2);
        expect(commandMocks.markSeenBatch).not.toHaveBeenCalled();
        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            []
        );
    });

    it('keeps mark-all-seen running once and marks failed dismissals read instead', async () => {
        const announcement = {
            id: 'notif_announcement',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses: [{ type: 'delete', icon: 'check', text: 'Dismiss' }],
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(announcement);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            { ...announcement, seen: true }
        ]);
        const dismissal = createDeferred<void>();
        notificationActionMocks.sendNotificationButtonResponse.mockReturnValue(
            dismissal.promise
        );

        const marking = markAllVrcNotificationsSeen();
        await expect(markAllVrcNotificationsSeen()).resolves.toEqual({
            failedCount: 0
        });
        dismissal.reject(new Error('Too many requests'));

        await expect(marking).resolves.toEqual({ failedCount: 0 });
        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledTimes(1);
        expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
            items: [
                {
                    id: announcement.id,
                    version: 2,
                    type: 'group.announcement',
                    location: 'local'
                }
            ]
        });
        const state = useVrcNotificationStore.getState();
        expect(state.markAllSeenProgress).toBe(null);
        expect(
            state.rows.find((row) => row.id === announcement.id)
        ).toMatchObject({ seen: true });
        expect(selectMarkAllSeenRowState(state, announcement.id)).toBe(null);
    });

    /**
     * 站外提醒（星遇同频）算通知中心里的未读，但不算「托盘上在等你处理的事」。
     *
     * 两个口径必须分开：`unseenCount` 含站外提醒（应用内该有角标），而喂给
     * 外壳的 `vrcUnseenNotificationCount` 只数需要动作的行。混在一起会让
     * 系统托盘图标常亮成一盏状态灯。
     */
    it('counts out-of-app notices as unread without lighting the tray', async () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            {
                id: 'vrcc_42',
                source: 'vrcc',
                type: 'vrcc.notice',
                version: 2,
                seen: false,
                created_at: new Date().toISOString()
            },
            {
                id: 'notif_friend_request',
                type: 'friendRequest',
                version: 1,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await loadVrcNotificationsForCurrentUser();

        const state = useVrcNotificationStore.getState();
        // 应用内角标：两条都算。
        expect(state.unseenCount).toBe(2);
        // 系统托盘：只算好友请求那一条。
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(1);
    });

    /** 只有站外提醒时，托盘一个红点都不该有。 */
    it('leaves the tray clean when only out-of-app notices are unread', async () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            {
                id: 'vrcc_7',
                source: 'vrcc',
                type: 'vrcc.notice',
                version: 2,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await loadVrcNotificationsForCurrentUser();

        expect(useVrcNotificationStore.getState().unseenCount).toBe(1);
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
    });

    /**
     * 站外提醒不进 VRChat 的分类桶（那是它自己分栏的地盘），
     * 但仍然算应用内总数——「有几件事没看」和来源无关。
     */
    it('keeps out-of-app rows out of the VRChat buckets while still counting them', async () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            {
                id: 'not_friend',
                type: 'friendRequest',
                version: 2,
                seen: false,
                created_at: new Date().toISOString()
            },
            {
                id: 'vrcc_9',
                source: 'vrcc',
                type: 'vrcc.notice',
                version: 2,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await loadVrcNotificationsForCurrentUser();

        const state = useVrcNotificationStore.getState();
        expect(state.unseenCount).toBe(2);
        expect(state.vrccUnseenCount).toBe(1);
        expect(state.categories.friend.unseen.map((row) => row.id)).toEqual([
            'not_friend'
        ]);
        expect(state.categories.other.unseen).toHaveLength(0);
    });

    // HEAD legacy store paging coverage moved to the actual bounded drawer
    // useVrccNotificationHistory/VrchatNotificationHistory suites (50 x 5 pages,
    // adjacent newer recovery, raw cursor retention and service generation reset).
    it('drops a same-account load that finishes after a direct reset', async () => {
        const staleLoad = createDeferred<NotificationRow[]>();
        notificationRepositoryMock.queryNotifications.mockReturnValueOnce(
            staleLoad.promise
        );

        const load = loadVrcNotificationsForCurrentUser();
        resetVrcNotificationState();
        staleLoad.resolve([
            {
                id: 'notif_stale',
                type: 'inviteResponse',
                version: 2,
                seen: false,
                created_at: '2026-08-16T02:00:00.000Z'
            }
        ]);
        await expect(load).resolves.toEqual([
            expect.objectContaining({ id: 'notif_stale' })
        ]);

        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [],
            unseenCount: 0,
            loadStatus: 'idle'
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
    });

    it('drops a same-account load failure that lands after a direct reset', async () => {
        const staleLoad = createDeferred<NotificationRow[]>();
        notificationRepositoryMock.queryNotifications.mockReturnValueOnce(
            staleLoad.promise
        );

        const load = loadVrcNotificationsForCurrentUser();
        resetVrcNotificationState();
        staleLoad.reject(new Error('stale failure'));

        await expect(load).resolves.toEqual([]);
        expect(useVrcNotificationStore.getState()).toMatchObject({
            loadStatus: 'idle',
            detail: ''
        });
    });

    it('clears rows and reports the missing session when no user is signed in', async () => {
        upsertVrcNotification({
            id: 'notif_unseen',
            type: 'invite',
            version: 2,
            seen: false
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(1);
        useRuntimeStore.getState().setAuthBootstrap({ currentUserId: '' });

        await expect(loadVrcNotificationsForCurrentUser()).resolves.toEqual([]);

        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [],
            unseenCount: 0,
            loadStatus: 'idle',
            detail: i18n.t('view.notifications.toast.no_current_user_session')
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
    });

    it('falls back to a plain load when refreshing without a session', async () => {
        useRuntimeStore.getState().setAuthBootstrap({ currentUserId: '' });

        await expect(refreshVrcNotificationsForCurrentUser()).resolves.toEqual(
            []
        );

        expect(commandMocks.sync).not.toHaveBeenCalled();
    });

    it('refreshes from VRChat when the center opens but not when it closes', async () => {
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);

        setVrcNotificationCenterOpen(false);
        expect(useVrcNotificationStore.getState().isCenterOpen).toBe(false);
        expect(commandMocks.sync).not.toHaveBeenCalled();

        openVrcNotificationCenter();
        expect(useVrcNotificationStore.getState()).toMatchObject({
            isCenterOpen: true,
            loadStatus: 'running'
        });
        await vi.waitFor(() =>
            expect(useVrcNotificationStore.getState().loadStatus).toBe('ready')
        );
        expect(commandMocks.sync).toHaveBeenCalledOnce();
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenCalledWith({ userId: 'usr_me', limit: 500 });
    });

    it('swallows a refresh failure triggered by opening the center', async () => {
        commandMocks.sync.mockRejectedValue(new Error('sync failed'));
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);

        setVrcNotificationCenterOpen(true);

        await vi.waitFor(() =>
            expect(useVrcNotificationStore.getState()).toMatchObject({
                loadStatus: 'error',
                detail: 'sync failed'
            })
        );
    });

    it('mirrors the unseen count into the shell as rows change', () => {
        upsertVrcNotification({
            id: 'notif_a',
            type: 'invite',
            version: 2,
            seen: false
        });
        upsertVrcNotification({
            id: 'notif_b',
            type: 'invite',
            version: 2,
            seen: false
        });
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(2);

        markVrcNotificationsSeen(' notif_a ');
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(1);

        expireVrcNotifications(['notif_b']);
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
        expect(
            useVrcNotificationStore
                .getState()
                .rows.find((row) => row.id === 'notif_b')
        ).toMatchObject({ expired: true, seen: true });

        upsertVrcNotification({
            id: 'notif_c',
            type: 'invite',
            version: 2,
            seen: false
        });
        resetVrcNotificationState();
        expect(useShellStore.getState().vrcUnseenNotificationCount).toBe(0);
    });

    it('ignores upserts without an id and blank id lists', () => {
        upsertVrcNotification({ id: '', type: 'invite', seen: false });
        markVrcNotificationsSeen(['', '  ']);
        expireVrcNotifications([]);
        patchVrcNotification('  ', { worldName: 'World' });

        expect(useVrcNotificationStore.getState().rows).toEqual([]);
    });

    it('patches non-empty display fields and mirrors world fields into details', () => {
        upsertVrcNotification({
            id: 'notif_patch',
            type: 'invite',
            version: 2,
            seen: true,
            senderDisplayName: 'Old Name',
            details: { worldId: 'wrld_1' }
        });

        patchVrcNotification(' notif_patch ', {
            senderDisplayName: 'New Name',
            senderUsername: '  ',
            worldName: 'World One',
            displayLocation: 'World One #123'
        });

        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            senderDisplayName: 'New Name',
            worldName: 'World One',
            displayLocation: 'World One #123',
            details: {
                worldId: 'wrld_1',
                worldName: 'World One',
                displayLocation: 'World One #123'
            }
        });
        expect(
            useVrcNotificationStore.getState().rows[0].senderUsername
        ).toBeUndefined();
    });

    it('keeps the same rows when a patch carries only blank fields', () => {
        upsertVrcNotification({
            id: 'notif_patch',
            type: 'invite',
            version: 2,
            seen: true
        });
        const rows = useVrcNotificationStore.getState().rows;

        patchVrcNotification('notif_patch', { worldName: '   ' });

        expect(useVrcNotificationStore.getState().rows).toBe(rows);
    });

    it('clears a failed flag once the row is later seen or expired', async () => {
        const first = {
            id: 'notif_first',
            type: 'invite',
            version: 2,
            seen: false
        };
        const second = { ...first, id: 'notif_second' };
        upsertVrcNotification(first);
        upsertVrcNotification(second);
        useVrcNotificationStore.setState({
            markAllSeenFailedIds: [first.id, second.id]
        });

        markVrcNotificationsSeen(first.id);
        expireVrcNotifications(second.id);

        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            []
        );
    });

    it('treats a read of a missing, already read or unscoped notification as a no-op', async () => {
        const seenRow = {
            id: 'notif_seen',
            type: 'inviteResponse',
            version: 2,
            seen: true
        };

        await expect(markVrcNotificationRead(null)).resolves.toEqual({
            remoteFailed: false,
            message: ''
        });
        await expect(markVrcNotificationRead(seenRow)).resolves.toEqual({
            remoteFailed: false,
            message: ''
        });
        useRuntimeStore.getState().setAuthBootstrap({ currentUserId: '' });
        await expect(
            markVrcNotificationRead({
                ...seenRow,
                seen: false
            })
        ).resolves.toEqual({ remoteFailed: false, message: '' });

        expect(commandMocks.markSeenBatch).not.toHaveBeenCalled();
    });

    it('keeps a pending optimistic read applied to rows loaded mid-batch', async () => {
        const unseen = {
            id: 'notif_pending',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        upsertVrcNotification(unseen);
        const batch = createDeferred<unknown>();
        commandMocks.markSeenBatch.mockReturnValueOnce(batch.promise);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            unseen
        ]);

        const reading = markVrcNotificationRead(unseen);
        await loadVrcNotificationsForCurrentUser();

        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: unseen.id,
            seen: true
        });
        batch.resolve({
            total: 1,
            succeeded: 1,
            failed: 0,
            items: [
                {
                    id: unseen.id,
                    state: 'succeeded',
                    effect: 'seen',
                    attempts: 1,
                    message: ''
                }
            ],
            lastError: null
        });
        await expect(reading).resolves.toEqual({
            remoteFailed: false,
            message: ''
        });
    });

    it('stops dismissing and leaves progress alone after a reset mid mark-all-seen', async () => {
        const responses = [{ type: 'delete', icon: 'check', text: 'Dismiss' }];
        const now = new Date().toISOString();
        upsertVrcNotification({
            id: 'notif_one',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses,
            created_at: now
        });
        upsertVrcNotification({
            id: 'notif_two',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses,
            created_at: now
        });
        const dismissal = createDeferred<void>();
        notificationActionMocks.sendNotificationButtonResponse.mockReturnValueOnce(
            dismissal.promise
        );

        const marking = markAllVrcNotificationsSeen();
        await vi.waitFor(() =>
            expect(
                notificationActionMocks.sendNotificationButtonResponse
            ).toHaveBeenCalledOnce()
        );
        resetVrcNotificationState();
        dismissal.resolve();

        await expect(marking).resolves.toEqual({ failedCount: 0 });
        expect(
            notificationActionMocks.sendNotificationButtonResponse
        ).toHaveBeenCalledOnce();
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
        expect(useVrcNotificationStore.getState()).toMatchObject({
            rows: [],
            markAllSeenProgress: null,
            markAllSeenFailedIds: []
        });
    });
    it('keeps new-generation optimistic reads when an old batch settles with the same id', async () => {
        const row: NotificationRow = {
            id: 'same_id',
            type: 'message',
            version: 2,
            seen: false
        };
        const stale = createDeferred<unknown>();
        const current = createDeferred<unknown>();
        commandMocks.markSeenBatch
            .mockReturnValueOnce(stale.promise)
            .mockReturnValueOnce(current.promise);
        const oldRead = markVrcNotificationRead(row);
        resetVrcNotificationState();
        const newRead = markVrcNotificationRead(row);
        stale.resolve({
            items: [{ id: row.id, effect: 'seen', state: 'succeeded' }]
        });
        await oldRead;
        notificationRepositoryMock.queryNotifications.mockResolvedValue([row]);
        await loadVrcNotificationsForCurrentUser();
        expect(useVrcNotificationStore.getState().rows[0].seen).toBe(true);
        current.resolve({
            items: [{ id: row.id, effect: 'seen', state: 'succeeded' }]
        });
        await newRead;
    });
});
