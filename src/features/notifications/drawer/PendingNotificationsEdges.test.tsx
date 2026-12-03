// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { queryPendingNotifications } from '@/repositories/notificationPersistenceRepository';

import { usePendingNotifications } from './usePendingNotifications';
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (original) => {
        const actual =
            await original<
                typeof import('@/repositories/notificationPersistenceRepository')
            >();
        return { ...actual, queryPendingNotifications: vi.fn() };
    }
);
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
});
const at = '2020-01-01T00:00:00.000Z';
const row = {
    id: 'raw_last',
    type: 'invite',
    seen: true,
    version: 1,
    createdAt: at
};
it('retains raw window on failed/non-advancing older requests and stops without inserting empty pages', async () => {
    const query = vi.mocked(queryPendingNotifications);
    query.mockResolvedValueOnce({
        rows: [row],
        totalCount: 100,
        hasMore: true,
        nextCursor: { id: row.id, createdAt: at },
        queriedAt: at
    });
    const { result } = renderHook(() =>
        usePendingNotifications('usr_edge', true)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    query.mockRejectedValueOnce(new Error('failed'));
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(result.current.status).toBe('error');
    expect(result.current.rows).toEqual([row]);
    query.mockResolvedValueOnce({
        rows: [row],
        totalCount: 100,
        hasMore: true,
        nextCursor: { id: row.id, createdAt: at },
        queriedAt: at
    });
    await act(async () => {
        await result.current.retry();
    });
    expect(result.current.status).toBe('error');
    expect(result.current.pageCount).toBe(1);
    query.mockResolvedValueOnce({
        rows: [],
        totalCount: 100,
        hasMore: false,
        nextCursor: null,
        queriedAt: at
    });
    await act(async () => {
        await result.current.retry();
    });
    expect(result.current.status).toBe('ready');
    expect(result.current.rows).toEqual([row]);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.pageCount).toBe(1);
    const calls = query.mock.calls.length;
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(query).toHaveBeenCalledTimes(calls);
});
