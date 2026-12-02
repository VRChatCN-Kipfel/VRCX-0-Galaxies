// @vitest-environment jsdom
import {
    act,
    cleanup,
    fireEvent,
    render,
    renderHook,
    screen,
    waitFor
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import {
    queryVrchatNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { useRuntimeStore } from '@/state/runtimeStore';
import {
    captureNotificationScope,
    useVrcNotificationStore
} from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';
import { useVrchatNotificationHistory } from './useVrchatNotificationHistory';

const mocks = vi.hoisted(() => ({
    query: vi.fn(),
    storeQuery: vi.fn(),
    pendingQuery: vi.fn()
}));
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (original) => {
        const actual =
            await original<
                typeof import('@/repositories/notificationPersistenceRepository')
            >();
        return {
            ...actual,
            queryVrchatNotifications: mocks.query,
            queryPendingNotifications: mocks.pendingQuery,
            default: { ...actual.default, queryNotifications: mocks.storeQuery }
        };
    }
);
vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));
vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: async () => {},
    setTaskbarOverlayNotification: async () => {}
}));
const at = '2020-01-01T00:00:00.000Z';
const makeRows = (count: number): NotificationRow[] =>
    Array.from({ length: count }, (_, i) => ({
        id: `n_${String(count - i).padStart(4, '0')}`,
        createdAt: at,
        type: 'message',
        version: 2,
        seen: true,
        message: `old history ${count - i}`
    }));
function database(rows: NotificationRow[]) {
    mocks.query.mockImplementation(async ({ before, after, limit = 50 }) => {
        const selected = rows.filter((row) =>
            before
                ? String(row.id) < before.id
                : after
                  ? String(row.id) > after.id
                  : true
        );
        return after ? selected.slice(-limit) : selected.slice(0, limit);
    });
    mocks.storeQuery.mockResolvedValue(rows.slice(0, 50));
    mocks.pendingQuery.mockResolvedValue({
        rows: [],
        totalCount: 0,
        hasMore: false,
        nextCursor: null,
        queriedAt: at
    });
}
async function loadStore() {
    useRuntimeStore.getState().setAuthBootstrap({ currentUserId: 'usr_test' });
    await useVrcNotificationStore.getState().loadForCurrentUser();
}
const handlers = {
    onAcceptFriendRequest: vi.fn(),
    onAcceptRequestInvite: vi.fn(),
    onDeleteNotification: vi.fn(),
    onHideNotification: vi.fn(),
    onIgnoreNotificationLocally: vi.fn(),
    onJoinQueueReady: vi.fn(),
    onMarkSeen: vi.fn(),
    onSendInviteResponseWithMessage: vi.fn(),
    onSendNotificationResponse: vi.fn()
};
function Drawer() {
    const categories = useVrcNotificationStore((state) => state.categories);
    return (
        <NotificationDrawerList
            categories={categories}
            currentUserId="usr_test"
            handlers={handlers}
            canInviteFromCurrentLocation={false}
            onNavigateToTable={vi.fn()}
        />
    );
}
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    useVrcNotificationStore.getState().resetVrcNotificationState();
});

it('shows seen history older than 24h from actual store-derived empty buckets without changing counts', async () => {
    database(makeRows(3));
    await loadStore();
    expect(useVrcNotificationStore.getState().categories.other.recent).toEqual(
        []
    );
    render(<Drawer />);
    await waitFor(() => expect(screen.getByText('old history 3')).toBeTruthy());
    expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
    expect(useVrcNotificationStore.getState().rows).toHaveLength(3);
});

it('keeps unknown VRChat system history and old pending actions reachable, syncing actions without count changes', async () => {
    const pending: NotificationRow = {
        id: 'pending',
        type: 'invite',
        version: 1,
        seen: true,
        message: 'old pending invite',
        createdAt: at
    };
    const unknown: NotificationRow = {
        id: 'unknown',
        type: 'future.system.notice',
        version: 2,
        seen: true,
        expired: true,
        message: 'unknown expired system history',
        createdAt: at
    };
    database([unknown]);
    mocks.storeQuery.mockResolvedValue([pending]);
    mocks.pendingQuery.mockResolvedValue({
        rows: [pending],
        totalCount: 1,
        hasMore: false,
        nextCursor: null,
        queriedAt: at
    });
    await loadStore();
    render(<Drawer />);
    await waitFor(() =>
        expect(screen.getByText('unknown expired system history')).toBeTruthy()
    );
    expect(screen.getByText('old pending invite')).toBeTruthy();
    expect(
        screen.getByText('side_panel.notification_center.group_pending')
    ).toBeTruthy();
    expect(
        screen.getByText('side_panel.notification_center.group_system')
    ).toBeTruthy();
    expect(useVrcNotificationStore.getState().pendingInviteCount).toBe(1);
    act(() => {
        useVrcNotificationStore.getState().expireNotifications('pending');
    });
    expect(screen.queryByText('old pending invite')).toBeNull();
    expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
});

it('bounds automatic initial IO callbacks even when folded pages never grow visible rows, with manual recovery', async () => {
    const rows = makeRows(1000).map((row) => ({ ...row, groupKey: 'same' }));
    database(rows);
    await loadStore();
    let observers = 0;
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            active = true;
            constructor(
                private callback: IntersectionObserverCallback,
                options: IntersectionObserverInit
            ) {
                expect(options.root).toBeTruthy();
                observers++;
            }
            observe(target: Element) {
                queueMicrotask(() => {
                    if (this.active)
                        this.callback(
                            [
                                {
                                    isIntersecting: true,
                                    target
                                } as IntersectionObserverEntry
                            ],
                            this as unknown as IntersectionObserver
                        );
                });
            }
            disconnect() {
                this.active = false;
            }
        }
    );
    render(<Drawer />);
    await waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(6));
    await act(async () => {
        await Promise.resolve();
    });
    expect(mocks.query).toHaveBeenCalledTimes(6);
    expect(observers).toBeGreaterThanOrEqual(6);
    expect(
        document.querySelectorAll('[data-virtual-vrchat-key]').length
    ).toBeLessThan(20);
    expect(useVrcNotificationStore.getState().rows).toHaveLength(50);
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.loading_older'
        })
    );
    await waitFor(() =>
        expect(mocks.query.mock.calls.length).toBeGreaterThan(6)
    );
    expect(
        screen.getByRole('button', { name: 'table.pagination.previous' })
    ).toBeTruthy();
});

it('preserves actual store unseen/source counts and synchronizes in-window seen state', async () => {
    const unread: NotificationRow = { ...makeRows(1)[0], seen: false };
    const vrcc: NotificationRow = {
        id: 'vrcc',
        type: 'vrcc.notice',
        version: 2,
        seen: false,
        createdAt: at
    };
    database([unread]);
    mocks.storeQuery.mockResolvedValue([unread, vrcc]);
    await loadStore();
    const { result } = renderHook(() => {
        const revision = useVrcNotificationStore((state) => state.rows);
        return useVrchatNotificationHistory('usr_test', true, revision);
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.rows[0].seen).toBe(false);
    expect(useVrcNotificationStore.getState().unseenCount).toBe(2);
    expect(useVrcNotificationStore.getState().vrccUnseenCount).toBe(1);
    act(() =>
        useVrcNotificationStore.getState().markNotificationsSeen('n_0001')
    );
    expect(result.current.rows[0].seen).toBe(true);
    expect(useVrcNotificationStore.getState().unseenCount).toBe(1);
    expect(useVrcNotificationStore.getState().vrccUnseenCount).toBe(1);
});

it('applies only scoped successful deltas, retains deleted raw cursor and prunes evicted deltas', async () => {
    const db = makeRows(301);
    database(db);
    await loadStore();
    const scope = captureNotificationScope()!;
    const revision: NotificationRow[] = [];
    const { result } = renderHook(() =>
        useVrchatNotificationHistory('usr_test', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const last = result.current.rows.at(-1)!;
    act(() => {
        useVrcNotificationStore.getState().removeNotification(String(last.id), {
            ...scope,
            currentUserEndpoint: 'wrong'
        });
    });
    expect(result.current.rows).toHaveLength(50);
    act(() =>
        useVrcNotificationStore
            .getState()
            .removeNotification(String(last.id), scope)
    );
    expect(result.current.rows).toHaveLength(49);
    expect(result.current.rawOldestId).toBe(last.id);
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(queryVrchatNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_test',
        before: { id: last.id, createdAt: at },
        limit: 50
    });
    act(() => useVrcNotificationStore.getState().expireNotifications('n_0251'));
    expect(
        result.current.rows.find((row) => row.id === 'n_0251')?.expired
    ).toBe(true);
    act(() =>
        useVrcNotificationStore.getState().markNotificationsSeen('n_0250')
    );
    expect(result.current.rows.find((row) => row.id === 'n_0250')?.seen).toBe(
        true
    );
    for (let i = 0; i < 5; i++)
        await act(async () => {
            await result.current.loadOlder();
        });
    expect(result.current.deltaCount).toBe(0);
    expect(result.current.rows.length).toBeLessThanOrEqual(250);
});

it('keeps old pending revision rows outside queried history without loading pending or changing global counts', async () => {
    const historyRows = makeRows(2);
    const pending: NotificationRow = {
        id: 'old_pending',
        type: 'invite',
        version: 1,
        seen: false,
        createdAt: at
    };
    database(historyRows);
    mocks.storeQuery.mockResolvedValue([pending]);
    await loadStore();
    const counts = {
        unseenCount: useVrcNotificationStore.getState().unseenCount,
        pendingInviteCount:
            useVrcNotificationStore.getState().pendingInviteCount,
        vrccUnseenCount: useVrcNotificationStore.getState().vrccUnseenCount
    };
    // V1 invites remain actionable but do not contribute to unseen counts.
    expect(counts).toEqual({
        unseenCount: 0,
        pendingInviteCount: 1,
        vrccUnseenCount: 0
    });
    mocks.pendingQuery.mockClear();
    const { result } = renderHook(() => {
        const revision = useVrcNotificationStore((state) => state.rows);
        return useVrchatNotificationHistory('usr_test', true, revision);
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.rows).toEqual(historyRows);
    expect(result.current.rawOldestId).toBe(historyRows.at(-1)!.id);
    expect(mocks.query).toHaveBeenCalledWith({
        userId: 'usr_test',
        before: undefined,
        limit: 50
    });
    expect(mocks.pendingQuery).not.toHaveBeenCalled();
    expect(useVrcNotificationStore.getState().rows).toEqual([pending]);
    expect(useVrcNotificationStore.getState()).toMatchObject(counts);
});

it('bounds history to 250 and restores evicted newer and older pages without admitting unrelated live rows', async () => {
    const rows = makeRows(501);
    database(rows);
    const revision: NotificationRow[] = [];
    const { result, rerender } = renderHook(
        ({ rev }) => useVrchatNotificationHistory('usr_test', true, rev),
        { initialProps: { rev: revision } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let i = 0; i < 10; i++) {
        await act(async () => {
            await result.current.loadOlder();
        });
        expect(result.current.rows.length).toBeLessThanOrEqual(250);
    }
    expect(result.current.rows).toEqual(rows.slice(300));
    expect(result.current.done).toBe(true);
    expect(result.current.hasNewer).toBe(true);
    await act(async () => {
        await result.current.loadNewer();
    });
    expect(queryVrchatNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_test',
        after: { createdAt: at, id: 'n_0201' },
        limit: 50
    });
    expect(result.current.rows).toEqual(rows.slice(250, 500));
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(result.current.rows).toEqual(rows.slice(300));
    rerender({ rev: [{ id: 'unrelated', seen: false }] });
    expect(result.current.rows.some((row) => row.id === 'unrelated')).toBe(
        false
    );
    await act(async () => {
        await result.current.reloadLatest();
    });
    expect(result.current.rows).toEqual(rows.slice(0, 50));
    expect(result.current.hasNewer).toBe(false);
});
