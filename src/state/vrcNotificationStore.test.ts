import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';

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

vi.mock('@/repositories/notificationPersistenceRepository', () => ({
    default: notificationRepositoryMock
}));

vi.mock('@/services/notificationActionService', () => ({
    sendNotificationButtonResponse:
        notificationActionMocks.sendNotificationButtonResponse
}));

vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: vi.fn(() => Promise.resolve()),
    setTaskbarOverlayNotification: vi.fn(() => Promise.resolve())
}));

import { useRuntimeStore } from './runtimeStore';
import { useShellStore } from './shellStore';
import {
    subscribeNotificationRowMutations,
    captureNotificationScope,
    selectCanMarkAllSeen,
    selectCanMarkAllSeenForSource,
    selectMarkAllSeenRowState,
    useVrcNotificationStore
} from './vrcNotificationStore';

describe('vrcNotificationStore', () => {
    beforeEach(() => {
        notificationRepositoryMock.queryNotifications.mockReset();
        commandMocks.markSeenBatch.mockReset();
        commandMocks.sync.mockReset();
        notificationActionMocks.sendNotificationButtonResponse.mockReset();
        notificationActionMocks.sendNotificationButtonResponse.mockResolvedValue(
            undefined
        );
        commandMocks.markSeenBatch.mockImplementation(
            async ({
                items
            }: {
                items: Array<{
                    id: string;
                    version: number;
                    type: string;
                    location: 'local' | 'remote';
                }>;
            }) => ({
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
        useVrcNotificationStore.getState().resetVrcNotificationState();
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
            const pending = useVrcNotificationStore
                .getState()
                .markNotificationRead(row);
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
            await expect(
                useVrcNotificationStore.getState().markNotificationRead(row)
            ).resolves.toEqual({ remoteFailed: true, message: 'failure' });
            expect(listener).toHaveBeenCalledWith(
                expect.objectContaining({ kind: 'seen', ids: [row.id] })
            );
            listener.mockClear();
            commandMocks.markSeenBatch.mockRejectedValueOnce(
                new Error('local commit failed')
            );
            await expect(
                useVrcNotificationStore.getState().markNotificationRead(row)
            ).rejects.toThrow('local commit failed');
            expect(listener).not.toHaveBeenCalled();
            const scope = captureNotificationScope()!;
            useRuntimeStore
                .getState()
                .setAuthBootstrap({ currentUserId: 'usr_other' });
            useVrcNotificationStore
                .getState()
                .removeNotification('old_id', scope);
            expect(listener).not.toHaveBeenCalled();
        } finally {
            unsubscribe();
        }
    });

    it('controls center source, preserves it for generic opening, and resets with session state', () => {
        const store = useVrcNotificationStore.getState();
        const refresh = vi
            .spyOn(store, 'refreshForCurrentUser')
            .mockResolvedValue([]);
        try {
            expect(store.centerSource).toBe('vrchat');
            store.openCenter('vrcc');
            expect(useVrcNotificationStore.getState()).toMatchObject({
                isCenterOpen: true,
                centerSource: 'vrcc'
            });
            store.setCenterOpen(false);
            store.openCenter();
            expect(useVrcNotificationStore.getState().centerSource).toBe(
                'vrcc'
            );
            store.setCenterSource('vrchat');
            expect(useVrcNotificationStore.getState().centerSource).toBe(
                'vrchat'
            );
            store.openCenter('vrcc');
            store.resetVrcNotificationState();
            expect(useVrcNotificationStore.getState()).toMatchObject({
                isCenterOpen: false,
                centerSource: 'vrchat'
            });
        } finally {
            refresh.mockRestore();
        }
    });

    it.each(['vrcc', 'vrchat', 'all', undefined] as const)(
        'isolates mark-all targets for source %s and keeps the default all',
        async (source) => {
            const store = useVrcNotificationStore.getState();
            const rows: NotificationRow[] = [
                { id: 'chat', type: 'friendRequest', version: 1, seen: false },
                { id: 'notice', type: 'vrcc.notice', version: 2, seen: false },
                { id: 'note', type: 'vrcc.note.gift', version: 2, seen: false },
                {
                    id: 'future',
                    type: 'vrcc.future.kind',
                    version: 2,
                    seen: false
                },
                { id: 'invite', type: 'invite', version: 2, seen: true }
            ];
            rows.forEach((row) => store.upsertNotification(row));
            notificationRepositoryMock.queryNotifications.mockImplementation(
                async () => useVrcNotificationStore.getState().rows
            );
            const listener = vi.fn();
            const unsubscribe = subscribeNotificationRowMutations(listener);
            try {
                await store.markAllSeen(source);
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
                    pendingInviteCount: 1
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
                    pendingInviteCount: 1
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
            const store = useVrcNotificationStore.getState();
            store.upsertNotification(row);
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
            await expect(store.markAllSeen('vrchat')).resolves.toEqual({
                failedCount: 1
            });
            let state = useVrcNotificationStore.getState();
            expect(state.rows[0]).toMatchObject({
                seen: true,
                ...(effect === 'expired' ? { expired: true } : {})
            });
            expect(state.unseenCount).toBe(0);
            expect(state.pendingInviteCount).toBe(0);
            expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(true);
            expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
            expect(selectCanMarkAllSeen(state)).toBe(true);

            // Retry is derived from failed IDs, not progress.queuedIds (already null).
            expect(state.markAllSeenProgress).toBeNull();
            await expect(store.markAllSeen('vrchat')).resolves.toEqual({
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
                store.markNotificationRead(
                    useVrcNotificationStore.getState().rows[0]
                )
            ).resolves.toEqual({ remoteFailed: true, message: 'HTTP 500' });
            state = useVrcNotificationStore.getState();
            expect(state.markAllSeenFailedIds).toEqual([row.id]);
            await expect(
                store.markNotificationRead(state.rows[0])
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
        const store = useVrcNotificationStore.getState();
        store.upsertNotification({
            id: 'chat_failed',
            type: 'inviteResponse',
            version: 2,
            seen: true
        });
        store.upsertNotification({
            id: 'vrcc_failed',
            type: 'vrcc.notice',
            version: 2,
            seen: true
        });
        useVrcNotificationStore.setState({
            markAllSeenFailedIds: ['chat_failed', 'vrcc_failed']
        });
        const deferred = createDeferred<unknown>();
        commandMocks.markSeenBatch.mockReturnValueOnce(deferred.promise);
        const retry = store.markAllSeen('vrchat');
        let state = useVrcNotificationStore.getState();
        expect(state.markAllSeenFailedIds).toEqual(['vrcc_failed']);
        expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
        expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(false);
        expect(selectCanMarkAllSeen(state)).toBe(false);
        await expect(store.markAllSeen('vrcc')).resolves.toEqual({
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
        await store.markAllSeen('vrcc');
        state = useVrcNotificationStore.getState();
        expect(
            commandMocks.markSeenBatch.mock.calls[1][0].items.map(
                (item: { id: string }) => item.id
            )
        ).toEqual(['vrcc_failed']);
        expect(state.markAllSeenFailedIds).toEqual(['chat_failed']);
        expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
        expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(true);
        await store.markAllSeen('vrchat');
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
        const store = useVrcNotificationStore.getState();
        store.upsertNotification(row);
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
        await expect(store.markAllSeen('vrchat')).resolves.toEqual({
            failedCount: 1
        });
        expect(useVrcNotificationStore.getState().rows[0].seen).toBe(true);
        // Even a refreshed unread row with responses must retry read, never business dismiss.
        store.upsertNotification(row);
        await expect(store.markAllSeen('vrchat')).resolves.toEqual({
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
            const store = useVrcNotificationStore.getState();
            const row: NotificationRow = {
                id: 'ipc_retry',
                type: 'invite',
                version: 1,
                seen: true,
                expired: true
            };
            store.upsertNotification(row);
            store.upsertNotification({
                id: 'other_failure',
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
                    ? store.markAllSeen('vrchat')
                    : store.markNotificationRead(row)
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
            await store.markAllSeen('vrchat');
            expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(2);
            expect(
                useVrcNotificationStore.getState().markAllSeenFailedIds
            ).toEqual(['other_failure']);
        }
    );

    it('applies v1 invite expiration optimistically on an already-expired failed retry', async () => {
        const store = useVrcNotificationStore.getState();
        store.upsertNotification({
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
        const retry = store.markAllSeen('vrchat');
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
        await useVrcNotificationStore.getState().loadForCurrentUser();
        expect(useVrcNotificationStore.getState().rows).toHaveLength(2000);
    }

    it('caps live upserts so a long session cannot grow rows without bound', async () => {
        await loadRowsAtCap();
        const store = useVrcNotificationStore.getState();
        for (let index = 2000; index < 2050; index += 1) {
            store.upsertNotification({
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
        const store = useVrcNotificationStore.getState();

        store.upsertNotification({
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

    it('never truncates a list that was loaded from the database', async () => {
        const loaded = Array.from({ length: 2400 }, (_, index) => ({
            id: `notif_loaded_${index}`,
            type: 'inviteResponse',
            version: 2,
            seen: true,
            created_at: new Date(1700000000000 + index).toISOString()
        }));
        notificationRepositoryMock.queryNotifications.mockResolvedValue(loaded);

        await useVrcNotificationStore.getState().loadForCurrentUser();
        expect(useVrcNotificationStore.getState().rows).toHaveLength(2400);

        useVrcNotificationStore.getState().upsertNotification({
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

        const previousLoadPromise = useVrcNotificationStore
            .getState()
            .loadForCurrentUser();
        useVrcNotificationStore.getState().resetVrcNotificationState();
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_other',
            currentUserEndpoint: 'https://api.example.test/api/1'
        });
        await useVrcNotificationStore.getState().loadForCurrentUser();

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
        ).toHaveBeenCalledWith({ userId: 'usr_me' });
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenCalledWith({ userId: 'usr_other' });
    });

    it('preserves a realtime notification received while persisted rows load', async () => {
        const persistedRows = createDeferred<NotificationRow[]>();
        notificationRepositoryMock.queryNotifications.mockReturnValueOnce(
            persistedRows.promise
        );
        const load = useVrcNotificationStore.getState().loadForCurrentUser();
        useVrcNotificationStore.getState().upsertNotification({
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
        const load = useVrcNotificationStore.getState().loadForCurrentUser();
        useVrcNotificationStore.getState().upsertNotification({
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

        const previousRefreshPromise = useVrcNotificationStore
            .getState()
            .refreshForCurrentUser();
        useVrcNotificationStore.getState().resetVrcNotificationState();
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_other',
            currentUserEndpoint: 'https://api.example.test/api/1'
        });
        useVrcNotificationStore.getState().upsertNotification({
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
        useVrcNotificationStore.getState().upsertNotification(friendRequest);

        await useVrcNotificationStore.getState().markAllSeen();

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
        useVrcNotificationStore.getState().upsertNotification(friendRequest);

        await expect(
            useVrcNotificationStore
                .getState()
                .markNotificationRead(friendRequest)
        ).resolves.toEqual({ remoteFailed: false, message: '' });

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
        useVrcNotificationStore.getState().upsertNotification(friendRequest);

        await expect(
            useVrcNotificationStore.getState().markAllSeen()
        ).resolves.toEqual({ failedCount: 1 });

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
        useVrcNotificationStore.getState().upsertNotification(boop);

        await expect(
            useVrcNotificationStore.getState().markNotificationRead(boop)
        ).resolves.toEqual({ remoteFailed: true, message: 'HTTP 500' });

        const state = useVrcNotificationStore.getState();
        expect(state.rows[0]).toMatchObject({ id: boop.id, seen: true });
        expect(state.unseenCount).toBe(0);
        expect(selectMarkAllSeenRowState(state, boop.id)).toBe('failed');
        expect(
            notificationRepositoryMock.queryNotifications
        ).not.toHaveBeenCalled();
    });

    it('marks a pending invite read on VRChat and clears it from pending invites', async () => {
        const invite = {
            id: 'notif_invite',
            type: 'invite',
            version: 1,
            seen: true,
            created_at: new Date().toISOString()
        };
        useVrcNotificationStore.getState().upsertNotification(invite);
        expect(useVrcNotificationStore.getState().pendingInviteCount).toBe(1);

        await useVrcNotificationStore.getState().markNotificationRead(invite);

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
        expect(useVrcNotificationStore.getState()).toMatchObject({
            pendingInviteCount: 0
        });
        expect(useVrcNotificationStore.getState().rows[0]).toMatchObject({
            id: 'notif_invite',
            expired: true
        });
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
        useVrcNotificationStore.getState().upsertNotification(friendRequest);
        useVrcNotificationStore
            .getState()
            .upsertNotification(failedNotification);

        await expect(
            useVrcNotificationStore.getState().markAllSeen()
        ).resolves.toEqual({ failedCount: 1 });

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
        useVrcNotificationStore.getState().upsertNotification({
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

        await useVrcNotificationStore.getState().refreshForCurrentUser();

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

        await expect(
            useVrcNotificationStore.getState().refreshForCurrentUser()
        ).rejects.toThrow('Network unavailable');

        expect(useVrcNotificationStore.getState().rows[0]?.id).toBe(
            'notif_local'
        );
        expect(useVrcNotificationStore.getState()).toMatchObject({
            loadStatus: 'error',
            detail: 'Network unavailable'
        });
    });

    describe.each([
        'vrcc.notice',
        'vrcc.note.link',
        'vrcc.note.mutual',
        'vrcc.note.gift',
        'vrcc.note.invite',
        'vrcc.note.yq',
        'vrcc.note.map',
        'vrcc.note.about',
        'vrcc.future.source'
    ])('%s local read routing', (type) => {
        it.each(['single', 'all'])(
            'marks read through the %s path without remote routing',
            async (path) => {
                const notification = {
                    id: 'notif_vrcc_local',
                    type,
                    version: 2,
                    seen: false,
                    created_at: '2020-01-01T00:00:00.000Z'
                };
                useVrcNotificationStore
                    .getState()
                    .upsertNotification(notification);

                if (path === 'single') {
                    await useVrcNotificationStore
                        .getState()
                        .markNotificationRead(notification);
                } else {
                    await useVrcNotificationStore.getState().markAllSeen();
                }

                expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(1);
                expect(commandMocks.markSeenBatch).toHaveBeenCalledWith({
                    items: [
                        {
                            id: notification.id,
                            version: 2,
                            type,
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
        useVrcNotificationStore
            .getState()
            .upsertNotification(systemNotification);

        await useVrcNotificationStore.getState().markAllSeen();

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
        useVrcNotificationStore.getState().upsertNotification(announcement);
        useVrcNotificationStore.getState().upsertNotification(plain);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);

        await useVrcNotificationStore.getState().markAllSeen();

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

    it('marks pending invites read on VRChat during mark-all-seen', async () => {
        const invite = {
            id: 'notif_invite',
            type: 'invite',
            seen: true,
            created_at: new Date().toISOString()
        };
        const requestInvite = {
            id: 'notif_request_invite',
            type: 'requestInvite',
            seen: true,
            created_at: new Date().toISOString()
        };
        const expiredInvite = {
            id: 'notif_expired_invite',
            type: 'invite',
            seen: true,
            expired: true,
            created_at: new Date().toISOString()
        };
        useVrcNotificationStore.getState().upsertNotification(invite);
        useVrcNotificationStore.getState().upsertNotification(requestInvite);
        useVrcNotificationStore.getState().upsertNotification(expiredInvite);
        expect(useVrcNotificationStore.getState()).toMatchObject({
            unseenCount: 0,
            pendingInviteCount: 2
        });

        await useVrcNotificationStore.getState().markAllSeen();

        expect(commandMocks.markSeenBatch).toHaveBeenCalledTimes(1);
        expect(
            commandMocks.markSeenBatch.mock.calls[0][0].items
                .map((item: { id: string }) => item.id)
                .sort()
        ).toEqual(['notif_invite', 'notif_request_invite']);
        expect(useVrcNotificationStore.getState()).toMatchObject({
            pendingInviteCount: 0
        });
        expect(selectCanMarkAllSeen(useVrcNotificationStore.getState())).toBe(
            false
        );
    });

    it('marks non-system v2 notifications read after mark-all-seen', async () => {
        const activityNotification = {
            id: 'notif_activity',
            type: 'inviteResponse',
            version: 2,
            seen: false,
            created_at: new Date().toISOString()
        };
        useVrcNotificationStore
            .getState()
            .upsertNotification(activityNotification);

        await useVrcNotificationStore.getState().markAllSeen();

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
        useVrcNotificationStore
            .getState()
            .upsertNotification(systemNotification);
        useVrcNotificationStore
            .getState()
            .upsertNotification(activityNotification);

        await useVrcNotificationStore.getState().markAllSeen();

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

        useVrcNotificationStore
            .getState()
            .upsertNotification(activityNotification);

        await expect(
            useVrcNotificationStore.getState().markAllSeen()
        ).resolves.toEqual({ failedCount: 1 });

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
        useVrcNotificationStore.getState().upsertNotification(notification);

        await expect(
            useVrcNotificationStore.getState().markAllSeen()
        ).rejects.toThrow('IPC failed');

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
        useVrcNotificationStore.getState().upsertNotification(first);
        useVrcNotificationStore.getState().upsertNotification(second);
        useVrcNotificationStore.getState().upsertNotification(plain);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([]);
        const dismissCalls: Deferred<void>[] = [];
        notificationActionMocks.sendNotificationButtonResponse.mockImplementation(
            () => {
                const deferred = createDeferred<void>();
                dismissCalls.push(deferred);
                return deferred.promise;
            }
        );

        const marking = useVrcNotificationStore.getState().markAllSeen();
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

    it('keeps mark-all-seen running once and marks failed dismissals read instead', async () => {
        const announcement = {
            id: 'notif_announcement',
            type: 'group.announcement',
            version: 2,
            seen: false,
            responses: [{ type: 'delete', icon: 'check', text: 'Dismiss' }],
            created_at: new Date().toISOString()
        };
        useVrcNotificationStore.getState().upsertNotification(announcement);
        notificationRepositoryMock.queryNotifications.mockResolvedValue([
            { ...announcement, seen: true }
        ]);
        const dismissal = createDeferred<void>();
        notificationActionMocks.sendNotificationButtonResponse.mockReturnValue(
            dismissal.promise
        );

        const marking = useVrcNotificationStore.getState().markAllSeen();
        await expect(
            useVrcNotificationStore.getState().markAllSeen()
        ).resolves.toEqual({ failedCount: 0 });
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

        await useVrcNotificationStore.getState().loadForCurrentUser();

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
                type: 'vrcc.notice',
                version: 2,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await useVrcNotificationStore.getState().loadForCurrentUser();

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
                type: 'vrcc.notice',
                version: 2,
                seen: false,
                created_at: new Date().toISOString()
            }
        ]);

        await useVrcNotificationStore.getState().loadForCurrentUser();

        const state = useVrcNotificationStore.getState();
        expect(state.unseenCount).toBe(2);
        expect(state.vrccUnseenCount).toBe(1);
        expect(state.categories.friend.unseen.map((row) => row.id)).toEqual([
            'not_friend'
        ]);
        expect(state.categories.other.unseen).toHaveLength(0);
    });

    /**
     * 「加载更早」的接线：游标取当前最旧那一行的 `(created_at, id)`，
     * 读回来的一页接到尾巴上，短页即到底。
     */
    it('bounds the legacy history entry and preserves the 24h buckets', async () => {
        await loadRowsAtCap();
        const calls =
            notificationRepositoryMock.queryNotifications.mock.calls.length;
        await expect(
            useVrcNotificationStore.getState().loadOlderForCurrentUser()
        ).resolves.toBe(0);
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenCalledTimes(calls);
        expect(useVrcNotificationStore.getState().rows).toHaveLength(2000);
        expect(
            useVrcNotificationStore.getState().categories.friend.recent
        ).toEqual([]);
        expect(useVrcNotificationStore.getState().historyStatus).toBe('done');
    });

    it('pages older notifications from the oldest row and stops at a short page', async () => {
        const row = (id: string, createdAt: string): NotificationRow => ({
            id,
            type: 'inviteResponse',
            version: 2,
            seen: true,
            created_at: createdAt
        });

        notificationRepositoryMock.queryNotifications
            .mockResolvedValueOnce([
                row('n4', '2026-04-04T00:00:01.000Z'),
                row('n3', '2026-04-04T00:00:00.000Z')
            ])
            .mockResolvedValueOnce([
                row('n2', '2026-04-04T00:00:00.000Z'),
                row('n1', '2026-04-03T00:00:00.000Z')
            ]);

        await useVrcNotificationStore.getState().loadForCurrentUser();
        expect(
            useVrcNotificationStore.getState().rows.map((entry) => entry.id)
        ).toEqual(['n4', 'n3']);

        const added = await useVrcNotificationStore
            .getState()
            .loadOlderForCurrentUser();

        expect(added).toBe(2);
        expect(
            notificationRepositoryMock.queryNotifications
        ).toHaveBeenLastCalledWith(
            expect.objectContaining({
                before: {
                    createdAt: '2026-04-04T00:00:00.000Z',
                    id: 'n3'
                },
                limit: 50
            })
        );
        expect(
            useVrcNotificationStore.getState().rows.map((entry) => entry.id)
        ).toEqual(['n4', 'n3', 'n2', 'n1']);

        // 两行 < 每页 50 → 到底了；再调不该再发请求。
        expect(useVrcNotificationStore.getState().historyStatus).toBe('done');
        const calls =
            notificationRepositoryMock.queryNotifications.mock.calls.length;
        await expect(
            useVrcNotificationStore.getState().loadOlderForCurrentUser()
        ).resolves.toBe(0);
        expect(
            notificationRepositoryMock.queryNotifications.mock.calls.length
        ).toBe(calls);
    });
});
