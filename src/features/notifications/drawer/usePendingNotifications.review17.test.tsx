// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { useRuntimeStore } from '@/state/runtimeStore';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { usePendingNotifications } from './usePendingNotifications';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (original) => ({
        ...(await original<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        queryPendingNotifications: mocks.query
    })
);
vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: async () => {},
    setTaskbarOverlayNotification: async () => {}
}));
const userId = 'usr_review17';
const at = '2026-10-28T10:00:30.000Z';
const expiring: NotificationRow = {
    id: 'expiring',
    type: 'boop',
    version: 2,
    seen: false,
    createdAt: at,
    cursorCreatedAt: at,
    // Backend evaluates this boolean at query time; false must not freeze future expiry.
    expired: false,
    expiresAt: '2026-10-28T10:01:00.000Z'
};
async function flush(ms = 0) {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
}
beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => false
    });
    useRuntimeStore.getState().setAuthBootstrap({ currentUserId: userId });
    mocks.query.mockImplementation(async () => {
        const rows =
            Date.now() < Date.parse(expiring.expiresAt!) ? [expiring] : [];
        return {
            rows,
            totalCount: rows.length,
            hasMore: false,
            nextCursor: null,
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

it('review17: expires pending rows and refreshes authoritative count at a shared minute boundary', async () => {
    const { result } = renderHook(() => usePendingNotifications(userId, true));
    await flush();
    expect(result.current.rows).toHaveLength(1);
    expect(result.current.totalCount).toBe(1);
    await flush(30_000);
    expect(result.current.rows).toEqual([]);
    // Local expiry does not invent the authoritative count before query completion.
    expect(result.current.totalCount).toBe(1);
    await flush(150);
    expect(result.current.totalCount).toBe(0);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.query).toHaveBeenLastCalledWith({ userId, limit: 50 });
});

it('review17: subscribers share one minute timer, not one timer per pending row', async () => {
    const first = renderHook(() => usePendingNotifications(userId, true));
    const second = renderHook(() => usePendingNotifications(userId, true));
    await flush();
    expect(first.result.current.rows).toHaveLength(1);
    expect(second.result.current.rows).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
});

it('review17: invalid expiry remains pending and confirmed expired rows never revive', async () => {
    const rows = [
        { ...expiring, id: 'invalid', expiresAt: 'invalid' },
        {
            ...expiring,
            id: 'confirmed',
            expired: true,
            expiresAt: '2099-01-01T00:00:00Z'
        },
        {
            ...expiring,
            id: 'confirmed-local',
            $isExpired: true,
            expiresAt: '2099-01-01T00:00:00Z'
        }
    ];
    mocks.query.mockResolvedValue({
        rows,
        totalCount: 3,
        hasMore: false,
        nextCursor: null,
        queriedAt: at
    });
    const { result } = renderHook(() => usePendingNotifications(userId, true));
    await flush();
    expect(result.current.rows.map((row) => row.id)).toEqual(['invalid']);
    await flush(30_000);
    await flush(150);
    expect(result.current.rows.map((row) => row.id)).toEqual(['invalid']);
    expect(result.current.totalCount).toBe(3);
});

it('review17: minute meta retains current bounded-page cursor and does not check latest or reload pages', async () => {
    const makeRow = (id: number): NotificationRow => ({
        ...expiring,
        id: `pending_${String(id).padStart(4, '0')}`,
        expiresAt: null
    });
    const allRows = Array.from({ length: 301 }, (_, i) => makeRow(301 - i));
    mocks.query.mockImplementation(async ({ before, limit }) => {
        const selected = allRows.filter(
            (row) => !before || String(row.id) < before.id
        );
        const rows = selected.slice(0, limit);
        return {
            rows,
            totalCount:
                Date.now() < Date.parse('2026-10-28T10:01:00Z') ? 301 : 300,
            hasMore: selected.length > limit,
            nextCursor: rows.length
                ? { createdAt: at, id: String(rows.at(-1)!.id) }
                : null,
            queriedAt: new Date().toISOString()
        };
    });
    const { result } = renderHook(() => usePendingNotifications(userId, true));
    await flush();
    for (let i = 0; i < 5; i++)
        await act(async () => {
            await result.current.loadOlder();
        });
    const lastRequest = mocks.query.mock.lastCall![0];
    const ids = result.current.rows.map((row) => row.id);
    await flush(30_000);
    await flush(150);
    expect(mocks.query).toHaveBeenCalledTimes(7);
    expect(mocks.query).toHaveBeenLastCalledWith(lastRequest);
    expect(result.current.rows.map((row) => row.id)).toEqual(ids);
    expect(result.current.totalCount).toBe(300);
    expect(result.current.pageCount).toBe(5);
    expect(result.current.hasNewLatest).toBe(false);
    act(() => window.dispatchEvent(new Event('focus')));
    await flush(200);
    expect(mocks.query).toHaveBeenCalledTimes(7);
});
