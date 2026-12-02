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
    queryPendingNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { useRuntimeStore } from '@/state/runtimeStore';
import {
    captureNotificationScope,
    useVrcNotificationStore
} from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';
import { usePendingNotifications } from './usePendingNotifications';

const mocks = vi.hoisted(() => ({ query: vi.fn(), history: vi.fn() }));
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (original) => {
        const actual =
            await original<
                typeof import('@/repositories/notificationPersistenceRepository')
            >();
        return {
            ...actual,
            queryPendingNotifications: mocks.query,
            queryVrchatNotifications: mocks.history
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
        id: `pending_${String(count - i).padStart(4, '0')}`,
        createdAt: 'invalid display',
        cursorCreatedAt: at,
        type: 'invite',
        version: 1,
        seen: true,
        message: `pending ${count - i}`
    }));
function database(rows: NotificationRow[]) {
    mocks.query.mockImplementation(async ({ before, after, limit }) => {
        const selected = rows.filter((row) =>
            before
                ? String(row.id) < before.id
                : after
                  ? String(row.id) > after.id
                  : true
        );
        const page = after ? selected.slice(-limit) : selected.slice(0, limit);
        return {
            rows: page,
            totalCount: rows.length,
            hasMore: selected.length > limit,
            nextCursor: page.length
                ? {
                      id: String((after ? page[0] : page.at(-1))!.id),
                      createdAt: at
                  }
                : null,
            queriedAt: at
        };
    });
    mocks.history.mockResolvedValue([]);
}
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
    useVrcNotificationStore.getState().resetVrcNotificationState();
});

it('reaches >500 pending rows with 50x5 entity and metadata windows and adjacent newer recovery', async () => {
    const rows = makeRows(601);
    database(rows);
    const { result } = renderHook(() =>
        usePendingNotifications('usr_pending', true)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.totalCount).toBe(601);
    for (let i = 0; i < 12; i++) {
        await act(async () => {
            await result.current.loadOlder();
        });
        expect(result.current.rows.length).toBeLessThanOrEqual(250);
        expect(result.current.pageCount).toBeLessThanOrEqual(5);
    }
    expect(result.current.rows.at(-1)?.id).toBe('pending_0001');
    expect(result.current.hasMore).toBe(false);
    const first = result.current.rows[0];
    await act(async () => {
        await result.current.loadNewer();
    });
    expect(queryPendingNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_pending',
        limit: 50,
        after: { id: first.id, createdAt: at }
    });
    expect(result.current.hasMore).toBe(true);
    for (let i = 0; i < 8; i++)
        await act(async () => {
            await result.current.loadNewer();
        });
    expect(result.current.rows).toEqual(rows.slice(0, 250));
    expect(result.current.hasNewer).toBe(false);
    for (let i = 0; i < 8; i++)
        await act(async () => {
            await result.current.loadOlder();
        });
    expect(result.current.rows.at(-1)?.id).toBe('pending_0001');
    expect(result.current.pageCount).toBeLessThanOrEqual(5);
    expect(useVrcNotificationStore.getState().rows).toEqual([]);
    expect(useVrcNotificationStore.getState().unseenCount).toBe(0);
});

it('applies only confirmed mutations, preserves raw cursor and defers independent count refresh', async () => {
    const rows = makeRows(51);
    const action = {
        ...rows[0],
        type: 'friendRequest',
        version: 2,
        seen: false
    };
    rows[0] = action;
    database(rows);
    useRuntimeStore
        .getState()
        .setAuthBootstrap({ currentUserId: 'usr_pending' });
    const scope = captureNotificationScope()!;
    const { result } = renderHook(() =>
        usePendingNotifications('usr_pending', true)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    act(() =>
        useVrcNotificationStore
            .getState()
            .removeNotification(String(action.id), {
                ...scope,
                currentUserEndpoint: 'wrong'
            })
    );
    expect(result.current.rows).toHaveLength(50);
    act(() =>
        useVrcNotificationStore
            .getState()
            .markNotificationsSeen(String(action.id))
    );
    expect(result.current.rows.some((row) => row.id === action.id)).toBe(false);
    act(() =>
        useVrcNotificationStore
            .getState()
            .markNotificationsSeen(String(rows[1].id))
    );
    expect(result.current.rows.some((row) => row.id === rows[1].id)).toBe(true);
    const last = result.current.rows.at(-1)!;
    act(() =>
        useVrcNotificationStore
            .getState()
            .removeNotification(String(last.id), scope)
    );
    expect(result.current.totalCount).toBe(51);
    rows.splice(
        rows.findIndex((row) => row.id === last.id),
        1
    );
    await waitFor(() => expect(result.current.totalCount).toBe(50));
    expect(mocks.query).toHaveBeenCalledTimes(2);
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(mocks.query).toHaveBeenLastCalledWith({
        userId: 'usr_pending',
        limit: 50,
        before: { createdAt: at, id: last.id }
    });
});

it('ignores old-account query results and disables requests on other source', async () => {
    let resolve!: (
        value: Awaited<ReturnType<typeof queryPendingNotifications>>
    ) => void;
    mocks.query.mockImplementationOnce(
        () =>
            new Promise((done) => {
                resolve = done;
            })
    );
    const { result, rerender } = renderHook(
        ({ user, enabled }) => usePendingNotifications(user, enabled),
        { initialProps: { user: 'old', enabled: true } }
    );
    rerender({ user: 'new', enabled: false });
    await act(async () => {
        resolve({
            rows: makeRows(1),
            totalCount: 1,
            hasMore: false,
            nextCursor: null,
            queriedAt: at
        });
    });
    expect(result.current.rows).toEqual([]);
    expect(result.current.totalCount).toBe(0);
    expect(mocks.query).toHaveBeenCalledTimes(1);
});

it('renders authoritative pending title, deduplicates history and loads only pending on its control', async () => {
    const rows = makeRows(3).map((row) => ({ ...row, createdAt: at }));
    database(rows);
    mocks.query.mockResolvedValue({
        rows,
        totalCount: 601,
        hasMore: true,
        nextCursor: { createdAt: at, id: 'pending_0001' },
        queriedAt: at
    });
    mocks.history.mockResolvedValue([
        rows[0],
        {
            id: 'activity',
            type: 'message',
            version: 2,
            seen: true,
            message: 'activity history',
            createdAt: at
        },
        {
            id: 'system',
            type: 'future.system',
            seen: true,
            message: 'system history',
            createdAt: at
        }
    ]);
    const noop = vi.fn();
    render(
        <NotificationDrawerList
            currentUserId="usr_pending"
            categories={{
                friend: { unseen: [], recent: [] },
                group: { unseen: [], recent: [] },
                other: { unseen: [], recent: [] }
            }}
            canInviteFromCurrentLocation={false}
            onNavigateToTable={noop}
            handlers={{
                onAcceptFriendRequest: noop,
                onAcceptRequestInvite: noop,
                onDeleteNotification: noop,
                onHideNotification: noop,
                onIgnoreNotificationLocally: noop,
                onJoinQueueReady: noop,
                onMarkSeen: noop,
                onSendInviteResponseWithMessage: noop,
                onSendNotificationResponse: noop
            }}
        />
    );
    await waitFor(() => expect(screen.getByText('(601)')).toBeTruthy());
    expect(screen.getAllByText('pending 3')).toHaveLength(1);
    const historyCalls = mocks.history.mock.calls.length;
    const root = document.querySelector(
        '[data-notification-scroll-viewport]'
    ) as HTMLDivElement;
    root.scrollTop = 500;
    const controls = document.querySelector('[data-pending-controls]')!;
    fireEvent.click(controls.querySelector('button')!);
    await waitFor(() => expect(mocks.query).toHaveBeenCalledTimes(2));
    expect(mocks.history).toHaveBeenCalledTimes(historyCalls);
    expect(root.scrollTop).not.toBe(0);
});
