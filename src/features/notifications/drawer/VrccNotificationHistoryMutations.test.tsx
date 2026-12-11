// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { commands } from '@/platform/tauri/bindings';
import {
    queryVrccNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { reconcileVrccNotificationHistory } from '@/services/notificationHistoryReconcileService';
import { markVrccRecentRead } from '@/services/vrccNotificationService';
import {
    captureNotificationScope,
    markVrcNotificationsSeen,
    resetVrcNotificationState
} from '@/services/vrcNotificationService';
import { useRuntimeStore } from '@/state/runtimeStore';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { useVrccNotificationHistory } from './useVrccNotificationHistory';

vi.mock('@/platform/tauri/bindings', async (original) => ({
    ...(await original<typeof import('@/platform/tauri/bindings')>()),
    commands: { appVrccRecentNotifications: vi.fn(), appVrccUnread: vi.fn() }
}));
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (original) => ({
        ...(await original<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        queryVrccNotifications: vi.fn()
    })
);
vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: async () => {},
    setTaskbarOverlayNotification: async () => {}
}));
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
    resetVrcNotificationState();
});
const revision: NotificationRow[] = [];
it('updates VRCC owned history from successful seen mutation outside the store first page', async () => {
    useRuntimeStore.getState().setAuthBootstrap({
        currentUserId: 'usr_test',
        currentUserEndpoint: 'endpoint'
    });
    vi.mocked(queryVrccNotifications).mockResolvedValue([
        {
            id: 'vrcc_old',
            source: 'vrcc',
            type: 'vrcc.notice',
            createdAt: '2020-01-01T00:00:00Z',
            seen: false,
            version: 2
        }
    ]);
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_test', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(useVrcNotificationStore.getState().rows).toEqual([]);
    act(() => markVrcNotificationsSeen('vrcc_old'));
    expect(result.current.rows[0].seen).toBe(true);
});

it('keeps a one-row raw cursor and rejects a late reconcile from a previous account', async () => {
    useRuntimeStore.getState().setAuthBootstrap({
        currentUserId: 'usr_test',
        currentUserEndpoint: 'endpoint'
    });
    const row: NotificationRow = {
        id: 'vrcc_single',
        source: 'vrcc',
        type: 'vrcc.notice',
        createdAt: '2020-01-01T00:00:00Z',
        seen: false
    };
    vi.mocked(queryVrccNotifications).mockResolvedValue([row]);
    const { result, rerender } = renderHook(
        ({ user }) => useVrccNotificationHistory(user, true, revision),
        { initialProps: { user: 'usr_test' } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const scope = captureNotificationScope()!;
    let resolve!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((done) => {
                resolve = done;
            })
    );
    act(() => reconcileVrccNotificationHistory(scope));
    useRuntimeStore.getState().setAuthBootstrap({
        currentUserId: 'usr_other',
        currentUserEndpoint: 'endpoint'
    });
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
        { ...row, id: 'vrcc_other' }
    ]);
    rerender({ user: 'usr_other' });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('vrcc_other'));
    await act(async () => resolve([{ ...row, seen: true }]));
    expect(result.current.rows[0].seen).toBe(false);
    expect(result.current.rawOldestId).toBe('vrcc_other');
});

it('reconciles a successful remote read across five owned pages even when unread refresh fails, without moving cursors or admitting new rows', async () => {
    useRuntimeStore.getState().setAuthBootstrap({
        currentUserId: 'usr_test',
        currentUserEndpoint: 'endpoint'
    });
    const at = '2020-01-01T00:00:00Z';
    const db: NotificationRow[] = Array.from({ length: 401 }, (_, i) => ({
        id: `vrcc_${String(401 - i).padStart(4, '0')}`,
        source: 'vrcc',
        type: 'vrcc.notice',
        createdAt: at,
        eventKind: 'today',
        seen: false
    }));
    vi.mocked(queryVrccNotifications).mockImplementation(
        async ({ before, after, limit = 50 }) => {
            const selected = db.filter((row) =>
                before
                    ? String(row.id) < before.id
                    : after
                      ? String(row.id) > after.id
                      : true
            );
            return after ? selected.slice(-limit) : selected.slice(0, limit);
        }
    );
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_test', true, revision, '', 'daily')
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let page = 0; page < 5; page++)
        await act(async () => {
            await result.current.loadOlder();
        });
    const ownedIds = result.current.rows.map((row) => row.id);
    const oldest = result.current.rawOldestId;
    const calls = vi.mocked(queryVrccNotifications).mock.calls.length;
    vi.mocked(commands.appVrccRecentNotifications).mockImplementation(
        async () => {
            for (const row of db) row.seen = true;
            db.unshift({
                id: 'vrcc_new',
                source: 'vrcc',
                type: 'vrcc.notice',
                createdAt: at,
                seen: false
            });
            return {} as Awaited<
                ReturnType<typeof commands.appVrccRecentNotifications>
            >;
        }
    );
    vi.mocked(commands.appVrccUnread).mockRejectedValueOnce(
        new Error('unread unavailable')
    );
    await act(async () => {
        await expect(markVrccRecentRead()).rejects.toThrow(
            'unread unavailable'
        );
    });
    await waitFor(() =>
        expect(result.current.rows.every((row) => row.seen === true)).toBe(true)
    );
    expect(result.current.rows.map((row) => row.id)).toEqual(ownedIds);
    expect(result.current.rawOldestId).toBe(oldest);
    expect(queryVrccNotifications).toHaveBeenCalledTimes(calls + 5);
    expect(
        vi
            .mocked(queryVrccNotifications)
            .mock.calls.slice(calls)
            .map(([query]) => query.vrccKinds)
    ).toEqual(Array.from({ length: 5 }, () => ['today']));
    expect(result.current.hasNewer).toBe(true);
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(queryVrccNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_test',
        before: { createdAt: at, id: oldest },
        vrccKinds: ['today'],
        limit: 50
    });
});
