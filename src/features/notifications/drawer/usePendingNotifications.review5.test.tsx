// @vitest-environment jsdom
import {
    act,
    cleanup,
    fireEvent,
    render,
    renderHook
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { useRuntimeStore } from '@/state/runtimeStore';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';
import { usePendingNotifications } from './usePendingNotifications';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (original) => ({
        ...(await original<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        queryPendingNotifications: mocks.query,
        queryVrchatNotifications: vi.fn(async () => [])
    })
);
vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: async () => {},
    setTaskbarOverlayNotification: async () => {}
}));
vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));
// Keep controls mounted in jsdom; virtual anchor behavior has its own suite.
vi.mock('./VirtualVrchatNotificationList', async (original) => {
    const actual =
        await original<typeof import('./VirtualVrchatNotificationList')>();
    return {
        ...actual,
        VirtualVrchatNotificationList: ({
            renderPendingControls
        }: {
            renderPendingControls(): React.ReactNode;
        }) => renderPendingControls()
    };
});
const at = '2026-10-28T10:00:00.000Z';
const userId = 'usr_review5';
let databaseRows: NotificationRow[];
const row = (id: number): NotificationRow => ({
    id: `pending_${String(id).padStart(4, '0')}`,
    createdAt: at,
    cursorCreatedAt: at,
    type: 'invite',
    version: 1,
    seen: true
});
async function flush(ms = 0) {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
}
beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    useRuntimeStore.getState().setAuthBootstrap({ currentUserId: userId });
    databaseRows = Array.from({ length: 301 }, (_, i) => row(301 - i));
    mocks.query.mockImplementation(async ({ before, after, limit }) => {
        const selected = databaseRows.filter((item) =>
            before
                ? String(item.id) < before.id
                : after
                  ? String(item.id) > after.id
                  : true
        );
        const rows = after ? selected.slice(-limit) : selected.slice(0, limit);
        return {
            rows,
            totalCount: databaseRows.length,
            hasMore: selected.length > limit,
            nextCursor: rows.length
                ? {
                      createdAt: at,
                      id: String((after ? rows[0] : rows.at(-1))!.id)
                  }
                : null,
            queriedAt: new Date().toISOString()
        };
    });
});
afterEach(() => {
    cleanup();
    useVrcNotificationStore.getState().resetVrcNotificationState();
    vi.resetAllMocks();
    vi.useRealTimers();
});

it('review5: coalesces arrivals into one latest-page reload without a render loop', async () => {
    const { result, rerender } = renderHook(() =>
        usePendingNotifications(userId, true)
    );
    await flush();
    expect(result.current.rows[0].id).toBe(row(301).id);
    act(() => {
        for (let id = 302; id <= 305; id++) {
            databaseRows.unshift(row(id));
            useVrcNotificationStore.getState().upsertNotification(row(id));
        }
    });
    await flush(200);
    expect(result.current.rows[0].id).toBe(row(305).id);
    expect(result.current.totalCount).toBe(305);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 4; i++) {
        rerender();
        await flush(200);
    }
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(result.current.rows).toHaveLength(50);
    act(() => useVrcNotificationStore.getState().setCenterOpen(false));
    await flush(200);
    expect(mocks.query).toHaveBeenCalledTimes(2);
});

it('review5: keeps an older bounded window/cursor and exposes new-latest hint with updated count', async () => {
    const { result } = renderHook(() => usePendingNotifications(userId, true));
    await flush();
    for (let i = 0; i < 5; i++) {
        await act(async () => {
            await result.current.loadOlder();
        });
    }
    expect(result.current.hasNewer).toBe(true);
    const ids = result.current.rows.map((item) => item.id);
    act(() => {
        databaseRows.unshift(row(302));
        useVrcNotificationStore.getState().upsertNotification(row(302));
    });
    await flush(200);
    expect(result.current.totalCount).toBe(302);
    expect(result.current.rows.map((item) => item.id)).toEqual(ids);
    expect(result.current.hasNewLatest).toBe(true);
    expect(mocks.query).toHaveBeenLastCalledWith({ userId, limit: 50 });
    expect(result.current.pageCount).toBe(5);
    const storeIds = useVrcNotificationStore
        .getState()
        .rows.map((item) => item.id);
    await act(async () => {
        await result.current.reloadLatest();
    });
    expect(result.current.rows[0].id).toBe(row(302).id);
    expect(result.current.hasNewLatest).toBe(false);
    expect(
        useVrcNotificationStore.getState().rows.map((item) => item.id)
    ).toEqual(storeIds);
});

it('review5: List preserves old-page scroll on arrival and returns to latest only on click', async () => {
    const noop = vi.fn();
    render(
        <NotificationDrawerList
            currentUserId={userId}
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
    await flush();
    const root = document.querySelector(
        '[data-notification-scroll-viewport]'
    ) as HTMLDivElement;
    for (let i = 0; i < 5; i++) {
        const controls = document.querySelector('[data-pending-controls]')!;
        fireEvent.click(controls.querySelector('button:last-of-type')!);
        await flush();
    }
    root.scrollTop = 500;
    act(() => {
        databaseRows.unshift(row(302));
        useVrcNotificationStore.getState().upsertNotification(row(302));
    });
    await flush(200);
    expect(root.scrollTop).toBe(500);
    const latest = document.querySelector('[data-pending-latest="new"]')!;
    expect(latest).toBeTruthy();
    fireEvent.click(latest);
    await flush();
    expect(root.scrollTop).toBe(0);
    expect(document.querySelector('[data-pending-latest="new"]')).toBeNull();
});
