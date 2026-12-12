// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { useCallback, useMemo } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import {
    VirtualVrccNotificationList,
    useVirtualVrccNotificationRows
} from './VirtualVrccNotificationList';
import { sectionVrccNotifications } from './vrccNotificationDates';
import { stackVrccNotifications } from './vrccNotificationStacks';
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});
it('keeps notification content stable during repeated animated height measurements', async () => {
    const callbacks = new Map<Element, ResizeObserverCallback>();
    let height = 100;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
        function () {
            return height;
        }
    );
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(private callback: ResizeObserverCallback) {}
            observe(element: Element) {
                callbacks.set(element, this.callback);
            }
            disconnect() {}
        }
    );
    const renders = vi.fn();
    function Row() {
        renders();
        return <span>content</span>;
    }
    function Harness() {
        const sections = useMemo(
            () =>
                sectionVrccNotifications(
                    [
                        {
                            id: 'a',
                            source: 'vrcc',
                            type: 'vrcc.notice',
                            createdAt: '2026-10-29T00:00:00Z'
                        }
                    ],
                    Date.now()
                ).map((s) => ({
                    ...s,
                    stacks: stackVrccNotifications(s.rows)
                })),
            []
        );
        const virtual = useVirtualVrccNotificationRows(sections, 'stable');
        const renderRow = useCallback(() => <Row />, []);
        const renderDate = useCallback(() => <h3>date</h3>, []);
        return (
            <div ref={virtual.viewportRef}>
                <VirtualVrccNotificationList
                    virtual={virtual}
                    renderRow={renderRow}
                    renderDate={renderDate}
                />
            </div>
        );
    }
    const { container } = render(<Harness />);
    const initial = renders.mock.calls.length;
    const row = container.querySelector(
        '[data-virtual-notification-key="vrcc:2026-10-29:a"]'
    )!;
    expect(callbacks.has(row)).toBe(true);
    for (let frame = 0; frame < 10; frame++) {
        height += 10;
        await act(async () => {
            callbacks.get(row)!([], {} as ResizeObserver);
        });
    }
    expect(renders.mock.calls.length - initial).toBe(0);
});
