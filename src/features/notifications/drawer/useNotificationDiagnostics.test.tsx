// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resetVrcNotificationState } from '@/services/vrcNotificationService';
import { useRuntimeStore } from '@/state/runtimeStore';

import { useNotificationDiagnostics } from './useNotificationDiagnostics';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (importOriginal) => ({
        ...(await importOriginal<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        queryNotificationDiagnostics: mocks.query
    })
);
vi.mock('@/services/shellIntegrationService', () => ({
    setTrayIconNotification: async () => {},
    setTaskbarOverlayNotification: async () => {}
}));
const response = (vrchat = 6, vrcc = 3) => ({
    bySource: {
        vrchat: {
            nullCount: 1,
            nonintegerCount: 2,
            outofrangeCount: 3,
            totalCount: vrchat
        },
        vrcc: {
            nullCount: 1,
            nonintegerCount: 1,
            outofrangeCount: 1,
            totalCount: vrcc
        }
    },
    queriedAt: '2026-01-01T00:00:00.000Z'
});
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
const flush = async () => {
    await act(async () => {});
};
beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    resetVrcNotificationState();
    useRuntimeStore.getState().setAuthBootstrap({
        currentUserId: 'usr_a',
        currentUserEndpoint: 'endpoint_a'
    });
    mocks.query.mockResolvedValue(response());
});
afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.resetAllMocks();
});

it('queries first enabled owner once and returns both physical-source counts unchanged', async () => {
    const revision: unknown[] = [];
    const { result, rerender } = renderHook(
        ({ enabled }) => useNotificationDiagnostics('usr_a', enabled, revision),
        { initialProps: { enabled: false } }
    );
    expect(result.current.status).toBe('idle');
    expect(mocks.query).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await flush();
    expect(mocks.query.mock.calls).toEqual([['usr_a']]);
    expect(result.current.data).toEqual(response());
    expect(result.current.status).toBe('ready');
    rerender({ enabled: true });
    await flush();
    expect(mocks.query).toHaveBeenCalledTimes(1);
});

it('search, filter, source and page UI rerenders do not query without revision changes', async () => {
    const revision: unknown[] = [];
    const { rerender } = renderHook(
        ({ search, filter, page, source }) => {
            void search;
            void filter;
            void page;
            void source;
            return useNotificationDiagnostics('usr_a', true, revision);
        },
        {
            initialProps: {
                search: '',
                filter: 'all',
                page: 1,
                source: 'vrchat'
            }
        }
    );
    await flush();
    rerender({ search: 'keyword', filter: 'maps', page: 4, source: 'vrcc' });
    await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
});

it('revision bursts mark dirty and coalesce at the 30 second throttle, not a resetting debounce', async () => {
    const { rerender } = renderHook(
        ({ revision }) => useNotificationDiagnostics('usr_a', true, revision),
        { initialProps: { revision: 0 } }
    );
    await flush();
    rerender({ revision: 1 });
    await act(async () => {
        await vi.advanceTimersByTimeAsync(29_000);
    });
    rerender({ revision: 2 });
    rerender({ revision: 3 });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
});

it('singleflights slow reads and drains one trailing dirty read after completion', async () => {
    const first = deferred<ReturnType<typeof response>>();
    const second = deferred<ReturnType<typeof response>>();
    mocks.query
        .mockReset()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValue(response());
    const { result, rerender } = renderHook(
        ({ revision }) => useNotificationDiagnostics('usr_a', true, revision),
        { initialProps: { revision: 0 } }
    );
    rerender({ revision: 1 });
    rerender({ revision: 2 });
    await act(async () => {
        await vi.advanceTimersByTimeAsync(45_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await act(async () => {
        first.resolve(response());
    });
    await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    await act(async () => {
        second.resolve(response(8));
    });
    expect(result.current.data?.bySource.vrchat.totalCount).toBe(8);
    await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
});

it('dirty during a fast request waits out the remainder of its throttle', async () => {
    const first = deferred<ReturnType<typeof response>>();
    mocks.query.mockReturnValueOnce(first.promise);
    const { rerender } = renderHook(
        ({ revision }) => useNotificationDiagnostics('usr_a', true, revision),
        { initialProps: { revision: 0 } }
    );
    rerender({ revision: 1 });
    await act(async () => {
        first.resolve(response());
        await vi.advanceTimersByTimeAsync(29_999);
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
});

it('initial failure is unknown, not zero; manual retry is independent and succeeds', async () => {
    mocks.query.mockRejectedValueOnce(new Error('database unavailable'));
    const { result } = renderHook(() =>
        useNotificationDiagnostics('usr_a', true, 0)
    );
    await flush();
    expect(result.current.status).toBe('error');
    expect(result.current.data).toBeNull();
    act(() => result.current.retry());
    await flush();
    expect(result.current.status).toBe('ready');
    expect(result.current.data).toEqual(response());
});

it('refresh failure retains last confirmed counts and explicitly reports error', async () => {
    const { result, rerender } = renderHook(
        ({ revision }) => useNotificationDiagnostics('usr_a', true, revision),
        { initialProps: { revision: 0 } }
    );
    await flush();
    mocks.query.mockRejectedValueOnce(new Error('read failed'));
    rerender({ revision: 1 });
    await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(result.current.status).toBe('error');
    expect(result.current.data).toEqual(response());
});

it('drops old owner/endpoint responses, including switch-away-and-back epochs', async () => {
    const old = deferred<ReturnType<typeof response>>();
    mocks.query.mockReturnValueOnce(old.promise);
    const { result, rerender } = renderHook(
        ({ userId }) => useNotificationDiagnostics(userId, true, 0),
        { initialProps: { userId: 'usr_a' } }
    );
    act(() =>
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_b',
            currentUserEndpoint: 'endpoint_b'
        })
    );
    rerender({ userId: 'usr_b' });
    await flush();
    act(() =>
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_a',
            currentUserEndpoint: 'endpoint_a'
        })
    );
    rerender({ userId: 'usr_a' });
    await flush();
    await act(async () => {
        old.resolve(response(999));
    });
    expect(result.current.data?.bySource.vrchat.totalCount).toBe(6);
});

it('same-owner endpoint changes start fresh diagnostics and discard the old endpoint result', async () => {
    const old = deferred<ReturnType<typeof response>>();
    mocks.query.mockReturnValueOnce(old.promise);
    const { result } = renderHook(() =>
        useNotificationDiagnostics('usr_a', true, 0)
    );
    act(() =>
        useRuntimeStore.getState().setAuthBootstrap({
            currentUserId: 'usr_a',
            currentUserEndpoint: 'endpoint_b'
        })
    );
    await flush();
    await act(async () => {
        old.resolve(response(999));
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(result.current.data?.bySource.vrchat.totalCount).toBe(6);
});

it('manual retries during a request do not create parallel reads', async () => {
    const first = deferred<ReturnType<typeof response>>();
    mocks.query.mockReturnValueOnce(first.promise);
    const { result } = renderHook(() =>
        useNotificationDiagnostics('usr_a', true, 0)
    );
    act(() => {
        result.current.retry();
        result.current.retry();
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    await act(async () => {
        first.resolve(response());
        await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
});

it('unmount clears a pending revision timer', async () => {
    const { rerender, unmount } = renderHook(
        ({ revision }) => useNotificationDiagnostics('usr_a', true, revision),
        { initialProps: { revision: 0 } }
    );
    await flush();
    rerender({ revision: 1 });
    unmount();
    await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
});

it('generation reset drops an in-flight result for the same owner and endpoint', async () => {
    const old = deferred<ReturnType<typeof response>>();
    mocks.query.mockReturnValueOnce(old.promise);
    const { result } = renderHook(() =>
        useNotificationDiagnostics('usr_a', true, 0)
    );
    act(() => resetVrcNotificationState());
    await flush();
    await act(async () => {
        old.resolve(response(999));
    });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(result.current.data?.bySource.vrchat.totalCount).toBe(6);
});

it('disabling cancels scheduled dirty reads and drops late errors; re-enable gets fresh counts', async () => {
    const { result, rerender } = renderHook(
        ({ enabled, revision }) =>
            useNotificationDiagnostics('usr_a', enabled, revision),
        { initialProps: { enabled: true, revision: 0 } }
    );
    await flush();
    rerender({ enabled: true, revision: 1 });
    rerender({ enabled: false, revision: 1 });
    expect(result.current.data).toBeNull();
    await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const old = deferred<ReturnType<typeof response>>();
    mocks.query.mockReturnValueOnce(old.promise);
    rerender({ enabled: true, revision: 1 });
    rerender({ enabled: false, revision: 1 });
    await act(async () => {
        old.reject(new Error('old scope'));
    });
    expect(result.current.status).toBe('idle');
    rerender({ enabled: true, revision: 1 });
    await flush();
    expect(result.current.data).toEqual(response());
});
