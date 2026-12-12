// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { readVrccWorldCovers } from '@/repositories/vrccMapRepository';

import { VrccNotificationWorldThumbnail } from './VrccNotificationWorldThumbnail';
vi.mock('@/repositories/vrccMapRepository', () => ({
    readVrccWorldCovers: vi.fn().mockResolvedValue({}),
    prefetchVrccWorldCovers: vi.fn().mockResolvedValue(0)
}));
afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});
it('uses the drawer root with zero margin and queries only after actual intersection', async () => {
    let callback!: IntersectionObserverCallback;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const create = vi.fn(function (
        cb: IntersectionObserverCallback,
        options?: IntersectionObserverInit
    ) {
        void options;
        callback = cb;
        return { observe, disconnect };
    });
    vi.stubGlobal('IntersectionObserver', create);
    const client = new QueryClient();
    const { container, unmount } = render(
        <QueryClientProvider client={client}>
            <div data-notification-scroll-viewport>
                <VrccNotificationWorldThumbnail
                    notification={{
                        source: 'vrcc',
                        type: 'vrcc.notice',
                        eventKind: 'map',
                        link: 'vrcc:map:wrld_test'
                    }}
                />
            </div>
        </QueryClientProvider>
    );
    expect(create.mock.calls[0]?.[1]).toEqual({
        root: container.querySelector('[data-notification-scroll-viewport]'),
        rootMargin: '0px',
        threshold: 0
    });
    expect(readVrccWorldCovers).not.toHaveBeenCalled();
    await act(async () => {
        callback(
            [
                {
                    isIntersecting: true,
                    intersectionRatio: 1
                } as IntersectionObserverEntry
            ],
            {} as IntersectionObserver
        );
    });
    await waitFor(() =>
        expect(readVrccWorldCovers).toHaveBeenCalledWith(['wrld_test'])
    );
    unmount();
    expect(disconnect).toHaveBeenCalled();
    client.clear();
});
