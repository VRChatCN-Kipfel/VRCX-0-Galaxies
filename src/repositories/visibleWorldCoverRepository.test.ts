import { afterEach, expect, it, vi } from 'vitest';
vi.mock('./vrccMapRepository', () => ({
    readVrccWorldCovers: vi.fn(),
    prefetchVrccWorldCovers: vi.fn()
}));
import {
    readVrccWorldCovers,
    prefetchVrccWorldCovers
} from './vrccMapRepository';
afterEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
});
it('deduplicates visible worlds, reads existing cache first and reuses cover addresses', async () => {
    vi.mocked(readVrccWorldCovers).mockResolvedValue({
        wrld_test: 'cached.png'
    });
    const { subscribeVisibleWorldCover } =
        await import('./visibleWorldCoverRepository');
    const a = vi.fn();
    const b = vi.fn();
    const stopA = subscribeVisibleWorldCover('wrld_test', a);
    const stopB = subscribeVisibleWorldCover('wrld_test', b);
    await vi.waitFor(() => expect(b).toHaveBeenCalledWith('cached.png'));
    expect(readVrccWorldCovers).toHaveBeenCalledTimes(1);
    expect(prefetchVrccWorldCovers).not.toHaveBeenCalled();
    stopA();
    stopB();
    const stopAgain = subscribeVisibleWorldCover('wrld_test', a);
    expect(readVrccWorldCovers).toHaveBeenCalledTimes(1);
    stopAgain();
});
it('removes offscreen queued tasks and cancels remaining work for the active world', async () => {
    let resolveRead!: (value: Record<string, string>) => void;
    vi.mocked(readVrccWorldCovers).mockImplementation(
        () =>
            new Promise((resolve) => {
                resolveRead = resolve;
            })
    );
    const { subscribeVisibleWorldCover } =
        await import('./visibleWorldCoverRepository');
    const stopA = subscribeVisibleWorldCover('wrld_a', vi.fn());
    const stopB = subscribeVisibleWorldCover('wrld_b', vi.fn());
    stopA();
    stopB();
    resolveRead({});
    await Promise.resolve();
    await Promise.resolve();
    expect(prefetchVrccWorldCovers).not.toHaveBeenCalled();
    expect(readVrccWorldCovers).toHaveBeenCalledTimes(1);
});
it('fills missing cache using the existing limiter then reads the stored cover', async () => {
    vi.mocked(readVrccWorldCovers)
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ wrld_new: 'new.png' });
    vi.mocked(prefetchVrccWorldCovers).mockResolvedValue(1);
    const { subscribeVisibleWorldCover } =
        await import('./visibleWorldCoverRepository');
    const listener = vi.fn();
    const stop = subscribeVisibleWorldCover('wrld_new', listener);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('new.png'));
    expect(prefetchVrccWorldCovers).toHaveBeenCalledWith(['wrld_new'], {
        signal: expect.any(AbortSignal)
    });
    stop();
});
