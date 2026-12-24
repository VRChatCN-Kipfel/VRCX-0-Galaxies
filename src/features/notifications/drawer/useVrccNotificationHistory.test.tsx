// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import {
    queryVrccNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { resetVrcNotificationState } from '@/services/vrcNotificationService';
import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';

import { useVrccNotificationHistory } from './useVrccNotificationHistory';
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (importOriginal) => ({
        ...(await importOriginal<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        queryVrccNotifications: vi.fn()
    })
);
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
});
const revision: NotificationRow[] = [];
const KNOWN_KINDS = new Set<string>(VRCC_NOTIFICATION_SOURCE.kinds);
const at = '2026-10-01T00:00:00Z';
const makeRows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
        id: `vrcc_${String(count - i).padStart(4, '0')}`,
        createdAt: at
    }));
function database(rows: NotificationRow[]) {
    vi.mocked(queryVrccNotifications).mockImplementation(
        async ({
            before,
            after,
            search = '',
            vrccKinds,
            vrccOther,
            limit = 50
        }) => {
            const matches = rows.filter((row) => {
                if (search && !String(row.message ?? '').includes(search))
                    return false;
                if (!vrccKinds && !vrccOther) return true;
                // 与后端一致：已知种类精确匹配，「其他」只收未识别或缺失的种类。
                const kind = row.eventKind ?? '';
                return (
                    (vrccKinds?.includes(kind) ?? false) ||
                    (Boolean(vrccOther) && !KNOWN_KINDS.has(kind))
                );
            });
            const selected = matches.filter((row) =>
                before
                    ? String(row.id) < before.id
                    : after
                      ? String(row.id) > after.id
                      : true
            );
            return after ? selected.slice(-limit) : selected.slice(0, limit);
        }
    );
}
it('uses the legal cursor field for invalid display timestamps in both directions', async () => {
    const cursorAt = '1970-01-01T00:00:00.000Z';
    const rows = makeRows(301).map((row) => ({
        ...row,
        createdAt: 'not-a-date',
        cursorCreatedAt: cursorAt
    }));
    database(rows);
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_1', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let page = 1; page <= 5; page++) {
        const last = result.current.rows.at(-1)!;
        await act(async () => {
            await result.current.loadOlder();
        });
        expect(queryVrccNotifications).toHaveBeenLastCalledWith({
            userId: 'usr_1',
            limit: 50,
            before: { createdAt: cursorAt, id: last.id }
        });
    }
    const first = result.current.rows[0];
    await act(async () => {
        await result.current.loadNewer();
    });
    expect(queryVrccNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_1',
        limit: 50,
        after: { createdAt: cursorAt, id: first.id }
    });
    expect(
        result.current.rows.every((row) => row.createdAt === 'not-a-date')
    ).toBe(true);
});

it('pages only the source using the last raw row cursor and stops on a short page', async () => {
    database(makeRows(51));
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_1', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(queryVrccNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_1',
        limit: 50,
        before: { createdAt: at, id: 'vrcc_0002' }
    });
    expect(result.current.rows).toHaveLength(51);
    expect(result.current.done).toBe(true);
});
it('keeps at most five raw pages and restores every evicted page using one newer query', async () => {
    const rows = makeRows(501);
    database(rows);
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_1', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let page = 1; page <= 10; page++) {
        await act(async () => {
            await result.current.loadOlder();
        });
        expect(result.current.rows.length).toBeLessThanOrEqual(250);
    }
    expect(result.current.done).toBe(true);
    expect(result.current.rows).toEqual(rows.slice(300));
    expect(result.current.hasNewer).toBe(true);
    for (let page = 0; page < 6; page++) {
        const first = result.current.rows[0];
        const calls = vi.mocked(queryVrccNotifications).mock.calls.length;
        await act(async () => {
            await result.current.loadNewer();
        });
        expect(queryVrccNotifications).toHaveBeenCalledTimes(calls + 1);
        expect(queryVrccNotifications).toHaveBeenLastCalledWith({
            userId: 'usr_1',
            limit: 50,
            after: { createdAt: at, id: first.id }
        });
        expect(result.current.rows.length).toBeLessThanOrEqual(250);
    }
    expect(result.current.rows).toEqual(rows.slice(0, 250));
    expect(result.current.done).toBe(false);
    await act(async () => {
        await result.current.loadNewer();
    });
    expect(result.current.hasNewer).toBe(false);
    expect(result.current.rows).toEqual(rows.slice(0, 250));
    // 向上丢弃的旧页仍可用before取回。
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(result.current.rows).toEqual(rows.slice(50, 300));
});
it('preserves browsed rows on revision, detects new latest and explicitly reloads', async () => {
    const rows: NotificationRow[] = makeRows(301);
    database(rows);
    const { result, rerender } = renderHook(
        ({ rev }) => useVrccNotificationHistory('usr_1', true, rev),
        { initialProps: { rev: revision } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let page = 1; page <= 5; page++)
        await act(async () => {
            await result.current.loadOlder();
        });
    const browsed = result.current.rows;
    rows.unshift({ id: 'vrcc_0302', createdAt: at });
    rerender({ rev: [...rows] });
    await waitFor(() => expect(result.current.hasNewLatest).toBe(true));
    expect(result.current.rows).toEqual(browsed);
    expect(queryVrccNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_1',
        limit: 1
    });
    await act(async () => {
        await result.current.reloadLatest();
    });
    expect(result.current.rows).toEqual(rows.slice(0, 50));
    expect(result.current.hasNewLatest).toBe(false);
    expect(result.current.hasNewer).toBe(false);
    rerender({ rev: [...rows] });
    await waitFor(() =>
        expect(queryVrccNotifications).toHaveBeenLastCalledWith({
            userId: 'usr_1',
            limit: 1
        })
    );
    expect(result.current.hasNewLatest).toBe(false);
});
it('reports a row whose kind only arrives after the window was loaded', async () => {
    const rows: NotificationRow[] = makeRows(60);
    database(rows);
    const { result, rerender } = renderHook(
        ({ rev }) => useVrccNotificationHistory('usr_1', true, rev),
        { initialProps: { rev: rows as NotificationRow[] } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));

    // 同一个 id、同一个游标，后到的响应才带来种类。
    rows[1] = { ...rows[1], eventKind: 'cross' };
    rerender({ rev: [...rows] });

    await waitFor(() => expect(result.current.hasNewLatest).toBe(true));
    await act(async () => {
        await result.current.reloadLatest();
    });
    expect(result.current.rows[1].eventKind).toBe('cross');
    expect(result.current.hasNewLatest).toBe(false);
});
it('reports a row whose kind changes after the window was loaded', async () => {
    const rows: NotificationRow[] = makeRows(60).map((row, index) => ({
        ...row,
        eventKind: index % 2 ? 'chat' : 'map'
    }));
    database(rows);
    const { result, rerender } = renderHook(
        ({ rev }) => useVrccNotificationHistory('usr_1', true, rev),
        { initialProps: { rev: rows as NotificationRow[] } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.rows[1].eventKind).toBe('chat');

    rows[1] = { ...rows[1], eventKind: 'cross' };
    rerender({ rev: [...rows] });

    await waitFor(() => expect(result.current.hasNewLatest).toBe(true));
    await act(async () => {
        await result.current.reloadLatest();
    });
    expect(result.current.rows[1].eventKind).toBe('cross');
});
it('retries the failed paging direction without discarding the window and ignores duplicate requests', async () => {
    database(makeRows(301));
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_1', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let page = 1; page <= 5; page++)
        await act(async () => {
            await result.current.loadOlder();
        });
    const browsed = result.current.rows;
    vi.mocked(queryVrccNotifications).mockRejectedValueOnce(
        new Error('offline')
    );
    await act(async () => {
        await result.current.loadNewer();
    });
    expect(result.current.status).toBe('error');
    expect(result.current.rows).toEqual(browsed);
    const calls = vi.mocked(queryVrccNotifications).mock.calls.length;
    await act(async () => {
        await Promise.all([result.current.retry(), result.current.retry()]);
    });
    expect(queryVrccNotifications).toHaveBeenCalledTimes(calls + 1);
    expect(result.current.status).toBe('ready');
    expect(result.current.rows[0].id).toBe('vrcc_0301');
});
it('drops late newer responses and stale callbacks after switching accounts including A-B-A', async () => {
    database(makeRows(301));
    const { result, rerender } = renderHook(
        ({ owner }) => useVrccNotificationHistory(owner, true, revision),
        { initialProps: { owner: 'usr_a' } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    for (let page = 1; page <= 5; page++)
        await act(async () => {
            await result.current.loadOlder();
        });
    let resolveOld!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveOld = resolve;
            })
    );
    const stale = result.current.loadNewer;
    act(() => {
        void result.current.loadNewer();
    });
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
        { id: 'b', createdAt: at }
    ]);
    rerender({ owner: 'usr_b' });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('b'));
    const calls = vi.mocked(queryVrccNotifications).mock.calls.length;
    await act(async () => {
        await stale();
    });
    expect(queryVrccNotifications).toHaveBeenCalledTimes(calls);
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
        { id: 'a-fresh', createdAt: at }
    ]);
    rerender({ owner: 'usr_a' });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('a-fresh'));
    const freshCalls = vi.mocked(queryVrccNotifications).mock.calls.length;
    await act(async () => {
        await stale();
        resolveOld(makeRows(50));
    });
    expect(queryVrccNotifications).toHaveBeenCalledTimes(freshCalls);
    expect(result.current.rows[0]?.id).toBe('a-fresh');
    expect(result.current.hasNewer).toBe(false);
});
it('invalidates late latest probes when disabled or explicitly reloading', async () => {
    database(makeRows(60));
    const { result, rerender } = renderHook(
        ({ rev, enabled }) => useVrccNotificationHistory('usr_a', enabled, rev),
        { initialProps: { rev: revision, enabled: true } }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let resolveProbe!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveProbe = resolve;
            })
    );
    rerender({ rev: [{}], enabled: true });
    await act(async () => {
        await result.current.reloadLatest();
        resolveProbe([{ id: 'new', createdAt: at }]);
    });
    expect(result.current.hasNewLatest).toBe(false);
    let resolvePage!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolvePage = resolve;
            })
    );
    act(() => {
        void result.current.loadOlder();
    });
    rerender({ rev: revision, enabled: false });
    await act(async () => {
        resolvePage(makeRows(10));
    });
    expect(result.current.rows).toEqual([]);
    expect(result.current.hasNewLatest).toBe(false);
});
it('does not accept an oversized page or replace existing history on a failed older query', async () => {
    database(makeRows(100));
    const { result } = renderHook(() =>
        useVrccNotificationHistory('usr_a', true, revision)
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const first = result.current.rows;
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce(makeRows(51));
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(result.current.status).toBe('error');
    expect(result.current.rows).toEqual(first);
    await act(async () => {
        await result.current.retry();
    });
    expect(result.current.rows).toHaveLength(100);
    expect(result.current.status).toBe('ready');
});
it('drops initial responses and latest probes belonging to a previous account', async () => {
    let resolveInitial!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications)
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveInitial = resolve;
                })
        )
        .mockResolvedValueOnce([{ id: 'b', createdAt: at }]);
    const { result, rerender } = renderHook(
        ({ owner, rev }) => useVrccNotificationHistory(owner, true, rev),
        {
            initialProps: { owner: 'usr_a', rev: revision }
        }
    );
    rerender({ owner: 'usr_b', rev: revision });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('b'));
    await act(async () => {
        resolveInitial([{ id: 'a', createdAt: at }]);
    });
    let resolveProbe!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveProbe = resolve;
            })
    );
    rerender({ owner: 'usr_b', rev: [{}] });
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
        { id: 'a-fresh', createdAt: at }
    ]);
    rerender({ owner: 'usr_a', rev: revision });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('a-fresh'));
    await act(async () => {
        resolveProbe([{ id: 'b-new', createdAt: at }]);
    });
    expect(result.current.rows[0]?.id).toBe('a-fresh');
    expect(result.current.hasNewLatest).toBe(false);
});
it('bounds more than 250 search hits and restores newer and older pages with the same keyword and category', async () => {
    const rows: NotificationRow[] = makeRows(1503).map((row, i) => ({
        ...row,
        message: i % 3 === 2 ? 'other' : 'Skywell',
        eventKind: i % 3 === 1 ? 'chat' : 'map'
    }));
    const hits = rows.filter(
        (row) => row.message === 'Skywell' && row.eventKind === 'map'
    );
    database(rows);
    const { result, rerender } = renderHook(
        ({ rev }) =>
            useVrccNotificationHistory('usr_1', true, rev, 'Skywell', 'maps'),
        {
            initialProps: { rev: revision }
        }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.rows).toEqual(hits.slice(0, 50));
    for (let page = 1; page <= 10; page++) {
        await act(async () => {
            await result.current.loadOlder();
        });
        expect(result.current.rows.length).toBeLessThanOrEqual(250);
        expect(queryVrccNotifications).toHaveBeenLastCalledWith(
            expect.objectContaining({
                search: 'Skywell',
                vrccKinds: ['map'],
                limit: 50,
                before: expect.any(Object)
            })
        );
    }
    expect(result.current.rows).toEqual(hits.slice(300));
    expect(result.current.done).toBe(true);
    for (let page = 0; page < 6; page++) {
        await act(async () => {
            await result.current.loadNewer();
        });
        expect(result.current.rows.length).toBeLessThanOrEqual(250);
        expect(queryVrccNotifications).toHaveBeenLastCalledWith(
            expect.objectContaining({
                search: 'Skywell',
                vrccKinds: ['map'],
                limit: 50,
                after: expect.any(Object)
            })
        );
    }
    expect(result.current.rows).toEqual(hits.slice(0, 250));
    await act(async () => {
        await result.current.loadOlder();
    });
    expect(result.current.rows).toEqual(hits.slice(50, 300));
    const browsed = result.current.rows;
    rows.unshift({
        id: 'vrcc_1504',
        createdAt: at,
        message: 'Skywell',
        eventKind: 'map'
    });
    rerender({ rev: [rows[0]] });
    await waitFor(() => expect(result.current.hasNewLatest).toBe(true));
    expect(result.current.rows).toEqual(browsed);
    expect(queryVrccNotifications).toHaveBeenLastCalledWith({
        userId: 'usr_1',
        search: 'Skywell',
        vrccKinds: ['map'],
        limit: 1
    });
    await act(async () => {
        await result.current.reloadLatest();
    });
    expect(result.current.rows).toEqual(
        rows
            .filter(
                (row) => row.message === 'Skywell' && row.eventKind === 'map'
            )
            .slice(0, 50)
    );
    expect(result.current.hasNewLatest).toBe(false);
});
it('筛选切回原类别后丢弃旧回调和分页响应', async () => {
    let resolveInitial!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications)
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveInitial = resolve;
                })
        )
        .mockResolvedValueOnce([{ id: 'b', createdAt: at }]);
    const { result, rerender } = renderHook(
        ({ filter }: { filter: 'maps' | 'daily' }) =>
            useVrccNotificationHistory('usr_1', true, revision, '', filter),
        { initialProps: { filter: 'maps' } }
    );
    const staleReload = result.current.reloadLatest;
    rerender({ filter: 'daily' });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('b'));
    await act(async () => {
        resolveInitial(makeRows(50));
    });
    expect(result.current.rows[0]?.id).toBe('b');
    const alphaRows = makeRows(301).map((row) => ({
        ...row,
        eventKind: 'map'
    }));
    database(alphaRows);
    rerender({ filter: 'maps' });
    await waitFor(() =>
        expect(result.current.rows).toEqual(alphaRows.slice(0, 50))
    );
    for (let page = 1; page <= 5; page++)
        await act(async () => {
            await result.current.loadOlder();
        });
    let resolveNewer!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveNewer = resolve;
            })
    );
    const staleNewer = result.current.loadNewer;
    act(() => {
        void result.current.loadNewer();
    });
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
        { id: 'beta-fresh', createdAt: at }
    ]);
    rerender({ filter: 'daily' });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('beta-fresh'));
    expect(result.current.hasNewer).toBe(false);
    expect(result.current.hasNewLatest).toBe(false);
    rerender({ filter: 'maps' });
    await waitFor(() =>
        expect(result.current.rows).toEqual(alphaRows.slice(0, 50))
    );
    const calls = vi.mocked(queryVrccNotifications).mock.calls.length;
    await act(async () => {
        await staleReload();
        await staleNewer();
        resolveNewer(alphaRows.slice(0, 50));
    });
    expect(queryVrccNotifications).toHaveBeenCalledTimes(calls);
    expect(result.current.rows).toEqual(alphaRows.slice(0, 50));
});
it('does not let a late keyword probe change the next keyword latest indicator', async () => {
    database(makeRows(60).map((row) => ({ ...row, message: 'alpha' })));
    const { result, rerender } = renderHook(
        ({ query, rev }) =>
            useVrccNotificationHistory('usr_1', true, rev, query),
        {
            initialProps: { query: 'alpha', rev: revision }
        }
    );
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let resolveProbe!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveProbe = resolve;
            })
    );
    rerender({ query: 'alpha', rev: [{}] });
    vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
        { id: 'beta', createdAt: at }
    ]);
    rerender({ query: 'beta', rev: revision });
    await waitFor(() => expect(result.current.rows[0]?.id).toBe('beta'));
    await act(async () => {
        resolveProbe([{ id: 'alpha-new', createdAt: at }]);
    });
    expect(result.current.rows[0]?.id).toBe('beta');
    expect(result.current.hasNewLatest).toBe(false);
});
it('checks revisions received while the initial latest page is pending', async () => {
    let resolvePage!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications)
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolvePage = resolve;
                })
        )
        .mockResolvedValueOnce([{ id: 'new', createdAt: at }]);
    const { result, rerender } = renderHook(
        ({ rev }) => useVrccNotificationHistory('usr_a', true, rev),
        { initialProps: { rev: revision } }
    );
    rerender({ rev: [{}] });
    await act(async () => {
        resolvePage([{ id: 'old', createdAt: at }]);
    });
    await waitFor(() => expect(result.current.hasNewLatest).toBe(true));
    expect(result.current.rows[0].id).toBe('old');
});

it('invalidates history pages and late results when service resets the same account generation', async () => {
    const rows = makeRows(1);
    database(rows);
    const renderedRows: NotificationRow[][] = [];
    const { result } = renderHook(() => {
        const value = useVrccNotificationHistory('usr_1', true, revision);
        renderedRows.push(value.rows);
        return value;
    });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    let staleDone!: (rows: NotificationRow[]) => void;
    let freshDone!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications)
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    staleDone = resolve;
                })
        )
        .mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    freshDone = resolve;
                })
        );
    let stale!: Promise<void>;
    act(() => {
        stale = result.current.reloadLatest();
    });
    renderedRows.length = 0;
    act(() => resetVrcNotificationState());
    expect(renderedRows.every((rows) => rows.length === 0)).toBe(true);
    expect(result.current.rows).toEqual([]);
    await act(async () => {
        staleDone([{ ...rows[0], id: 'stale' }]);
        await stale;
    });
    expect(result.current.rows).toEqual([]);
    await act(async () => freshDone([{ ...rows[0], id: 'fresh' }]));
    expect(result.current.rows[0].id).toBe('fresh');
});
