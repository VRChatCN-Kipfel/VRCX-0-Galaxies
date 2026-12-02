// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { queryPendingNotifications } from '@/repositories/notificationPersistenceRepository';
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
type Response = Awaited<ReturnType<typeof queryPendingNotifications>>;
const userId = 'usr_review15';
const at = '2026-10-28T10:00:00.000Z';
const response = (totalCount = 601, queriedAt = at): Response => ({
    rows: [
        { id: 'pending', type: 'invite', version: 1, seen: true, createdAt: at }
    ],
    totalCount,
    queriedAt,
    hasMore: false,
    nextCursor: null
});
function defer() {
    let resolve!: (value: Response) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<Response>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    mocks.query.mockReturnValueOnce(promise);
    return { resolve, reject };
}
function auth(currentUserId = userId, currentUserEndpoint = 'https://a') {
    useRuntimeStore
        .getState()
        .setAuthBootstrap({ currentUserId, currentUserEndpoint });
}
beforeEach(() => {
    useVrcNotificationStore.getState().resetVrcNotificationState();
    auth();
    mocks.query.mockResolvedValue(response());
});
afterEach(() => {
    cleanup();
    useVrcNotificationStore.getState().resetVrcNotificationState();
    vi.resetAllMocks();
});

it('review15: explicit latest reload retains confirmed count/time but stays loading, including failure/retry', async () => {
    const { result } = renderHook(() => usePendingNotifications(userId, true));
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const pending = defer();
    let request!: Promise<void>;
    act(() => {
        request = result.current.reloadLatest();
    });
    expect(result.current.status).toBe('loading');
    expect(result.current.totalCount).toBe(601);
    expect(result.current.queriedAt).toBe(at);
    expect(result.current.rows).toEqual([]);
    expect(result.current.pageCount).toBe(0);
    await act(async () => {
        pending.reject(new Error('offline'));
        await request;
    });
    expect(result.current.status).toBe('error');
    expect(result.current.totalCount).toBe(601);
    expect(result.current.queriedAt).toBe(at);
    const retry = defer();
    act(() => {
        request = result.current.retry();
    });
    expect(result.current.status).toBe('loading');
    expect(result.current.totalCount).toBe(601);
    const updatedAt = '2026-10-28T10:02:00.000Z';
    await act(async () => {
        retry.resolve(response(602, updatedAt));
        await request;
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.totalCount).toBe(602);
    expect(result.current.queriedAt).toBe(updatedAt);
});

it('review15: drawer remount keeps only confirmed metadata and performs a fresh latest query', async () => {
    const first = renderHook(() => usePendingNotifications(userId, true));
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    first.unmount();
    const pending = defer();
    const reopened = renderHook(() => usePendingNotifications(userId, true));
    expect(reopened.result.current.status).toBe('loading');
    expect(reopened.result.current.totalCount).toBe(601);
    expect(reopened.result.current.queriedAt).toBe(at);
    expect(reopened.result.current.rows).toEqual([]);
    expect(reopened.result.current.pageCount).toBe(0);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve(response(603)));
    expect(reopened.result.current.totalCount).toBe(603);
    expect(reopened.result.current.status).toBe('ready');
});

it.each(['account', 'endpoint', 'generation'] as const)(
    'review15: clears confirmed metadata on %s ABA while unmounted',
    async (kind) => {
        const first = renderHook(() => usePendingNotifications(userId, true));
        await waitFor(() => expect(first.result.current.status).toBe('ready'));
        first.unmount();
        act(() => {
            if (kind === 'account') {
                auth('other');
                auth();
            } else if (kind === 'endpoint') {
                auth(userId, 'https://b');
                auth();
            } else
                useVrcNotificationStore.getState().resetVrcNotificationState();
        });
        const pending = defer();
        const reopened = renderHook(() =>
            usePendingNotifications(userId, true)
        );
        expect(reopened.result.current.totalCount).toBe(0);
        expect(reopened.result.current.queriedAt).toBe('');
        expect(reopened.result.current.rows).toEqual([]);
        expect(reopened.result.current.status).toBe('loading');
        await act(async () => pending.resolve(response(7)));
        expect(reopened.result.current.totalCount).toBe(7);
    }
);

it('review15: ignores late pre-ABA results and clears metadata on mounted source/user/endpoint/epoch changes', async () => {
    const { result, rerender } = renderHook(
        ({ user, enabled }) => usePendingNotifications(user, enabled),
        { initialProps: { user: userId, enabled: true } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const old = defer();
    let request!: Promise<void>;
    act(() => {
        request = result.current.reloadLatest();
    });
    // Both changes are batched: an observed identity epoch still invalidates A -> B -> A.
    const current = defer();
    act(() => {
        auth(userId, 'https://b');
        auth();
    });
    expect(result.current.totalCount).toBe(0);
    expect(result.current.queriedAt).toBe('');
    await act(async () => {
        old.resolve(response(999));
        await request;
    });
    expect(result.current.totalCount).toBe(0);
    await act(async () => current.resolve(response(8)));
    expect(result.current.totalCount).toBe(8);
    rerender({ user: userId, enabled: false });
    expect(result.current.totalCount).toBe(0);
    expect(result.current.queriedAt).toBe('');
    expect(result.current.rows).toEqual([]);
    const next = defer();
    rerender({ user: 'other', enabled: true });
    expect(result.current.totalCount).toBe(0);
    expect(result.current.queriedAt).toBe('');
    await act(async () => next.resolve(response(9)));
    const epoch = defer();
    act(() => useVrcNotificationStore.getState().resetVrcNotificationState());
    expect(result.current.totalCount).toBe(0);
    expect(result.current.queriedAt).toBe('');
    await act(async () => epoch.resolve(response(10)));
    expect(result.current.totalCount).toBe(10);
});
