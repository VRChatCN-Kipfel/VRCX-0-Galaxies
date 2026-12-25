// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { resetVrcNotificationState } from '@/services/vrcNotificationService';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';

const state = vi.hoisted(() => ({
    rows: [] as NotificationRow[],
    capture: vi.fn()
}));
vi.mock('./useVrchatNotificationHistory', () => ({
    useVrchatNotificationHistory: () => ({
        rows: state.rows,
        status: 'ready',
        done: true
    })
}));
vi.mock('./useVrccNotificationHistory', () => ({
    useVrccNotificationHistory: () => ({
        rows: state.rows,
        status: 'ready',
        done: true
    })
}));
vi.mock('./usePendingNotifications', () => ({
    usePendingNotifications: () => ({
        rows: state.rows,
        totalCount: 0,
        status: 'ready'
    })
}));
// Keep the real flattening and virtualizer; observe their memoized output.
vi.mock('./VirtualVrchatNotificationList', async (original) => {
    const actual =
        await original<typeof import('./VirtualVrchatNotificationList')>();
    return {
        ...actual,
        useVirtualVrchatNotificationRows: (
            ...args: Parameters<typeof actual.useVirtualVrchatNotificationRows>
        ) => {
            const result = actual.useVirtualVrchatNotificationRows(...args);
            state.capture(args[0], result.entries);
            return result;
        }
    };
});
afterEach(() => {
    cleanup();
    resetVrcNotificationState();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

it('does not flatten inactive VRChat groups again during repeated viewport measurements', () => {
    const observers: {
        callback: ResizeObserverCallback;
        targets: Set<Element>;
    }[] = [];
    vi.stubGlobal(
        'ResizeObserver',
        class {
            targets = new Set<Element>();
            constructor(callback: ResizeObserverCallback) {
                observers.push({ callback, targets: this.targets });
            }
            observe(target: Element) {
                this.targets.add(target);
            }
            disconnect() {
                this.targets.clear();
            }
        }
    );
    let frameId = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        frames.set(++frameId, callback);
        return frameId;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const flushFrames = () => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach((callback) => callback(0));
    };
    useVrcNotificationStore.getState().setCenterSource('vrcc');
    const noop = vi.fn();
    render(
        <NotificationDrawerList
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
                onJoinQueueReady: noop,
                onMarkSeen: noop,
                onOpenGroupModeration: noop,
                onSendInviteResponseWithMessage: noop,
                onSendNotificationResponse: noop
            }}
        />
    );
    act(flushFrames);
    const viewport = document.querySelector(
        '[data-notification-scroll-viewport]'
    )!;
    let gutter = 20;
    let height = 300;
    Object.defineProperties(viewport, {
        offsetWidth: { configurable: true, get: () => 400 + gutter },
        clientWidth: { configurable: true, get: () => 400 },
        clientHeight: { configurable: true, get: () => height }
    });
    const initial = state.capture.mock.lastCall!;
    expect(initial[1]).toEqual([]);
    const callsBefore = state.capture.mock.calls.length;
    for (let i = 0; i < 5; i++) {
        gutter += 1;
        height += 10;
        act(() => {
            observers
                .filter((observer) => observer.targets.has(viewport))
                .forEach((observer) =>
                    observer.callback([], {} as ResizeObserver)
                );
            flushFrames();
        });
        expect(state.capture.mock.lastCall![0]).toBe(initial[0]);
        expect(state.capture.mock.lastCall![1]).toBe(initial[1]);
    }
    expect(state.capture.mock.calls.length).toBeGreaterThanOrEqual(
        callsBefore + 5
    );
});
