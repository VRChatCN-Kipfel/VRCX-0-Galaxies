// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen
} from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    NotificationSourceCapsule,
    type NotificationSourceKey
} from './NotificationSourceCapsule';

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const OPTIONS = [
    { key: 'vrchat' as const, label: 'VRChat', count: 4 },
    { key: 'vrcc' as const, label: 'Orbitune', count: 0 }
];

describe('NotificationSourceCapsule', () => {
    it('marks the active source as selected', () => {
        render(
            <NotificationSourceCapsule
                value="vrchat"
                options={OPTIONS}
                onChange={vi.fn()}
                label="Notification source"
            />
        );

        expect(
            screen
                .getByRole('tab', { name: /VRChat/ })
                .getAttribute('aria-selected')
        ).toBe('true');
        expect(
            screen
                .getByRole('tab', { name: /Orbitune/ })
                .getAttribute('aria-selected')
        ).toBe('false');
    });

    it('reports the clicked source and ignores clicks on the active one', () => {
        const onChange = vi.fn();
        render(
            <NotificationSourceCapsule
                value="vrchat"
                options={OPTIONS}
                onChange={onChange}
                label="Notification source"
            />
        );

        fireEvent.click(screen.getByRole('tab', { name: /Orbitune/ }));
        expect(onChange).toHaveBeenCalledWith('vrcc');

        onChange.mockClear();
        fireEvent.click(screen.getByRole('tab', { name: /VRChat/ }));
        expect(onChange).not.toHaveBeenCalled();
    });

    it('hides a zero count so an empty source does not look like a badge', () => {
        render(
            <NotificationSourceCapsule
                value="vrchat"
                options={OPTIONS}
                onChange={vi.fn()}
                label="Notification source"
            />
        );

        expect(screen.getByText('4')).toBeTruthy();
        // 0 的那一段只显示标签。
        expect(screen.getByRole('tab', { name: 'Orbitune' }).textContent).toBe(
            'Orbitune'
        );
    });
});

describe('NotificationSourceCapsule keyboard navigation', () => {
    function renderControlled() {
        const onChange = vi.fn();
        function ControlledCapsule() {
            const [value, setValue] = useState<NotificationSourceKey>('vrchat');
            return (
                <NotificationSourceCapsule
                    value={value}
                    options={OPTIONS}
                    onChange={(key) => {
                        onChange(key);
                        setValue(key);
                    }}
                    label="Notification source"
                />
            );
        }
        render(<ControlledCapsule />);
        return onChange;
    }

    function expectActiveTab(index: number) {
        screen.getAllByRole('tab').forEach((tab, tabIndex) => {
            expect(tab.getAttribute('aria-selected')).toBe(
                String(tabIndex === index)
            );
            expect(tab.tabIndex).toBe(tabIndex === index ? 0 : -1);
        });
        expect(document.activeElement).toBe(screen.getAllByRole('tab')[index]);
    }

    it('wraps left and right, updating controlled selection, focus and roving tabindex', () => {
        const onChange = renderControlled();
        const tabs = screen.getAllByRole('tab');
        tabs[0]!.focus();
        expectActiveTab(0);
        expect(screen.getByRole('tablist')).toBeTruthy();

        fireEvent.keyDown(tabs[0]!, { key: 'ArrowLeft' });
        expectActiveTab(1);
        expect(onChange).toHaveBeenLastCalledWith('vrcc');
        fireEvent.keyDown(tabs[1]!, { key: 'ArrowRight' });
        expectActiveTab(0);
        expect(onChange).toHaveBeenLastCalledWith('vrchat');
        fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
        expectActiveTab(1);
        fireEvent.keyDown(tabs[1]!, { key: 'ArrowLeft' });
        expectActiveTab(0);
        expect(onChange).toHaveBeenCalledTimes(4);
    });

    it('moves to Home and End, suppresses scrolling, and ignores unrelated keys', () => {
        const onChange = renderControlled();
        const tabs = screen.getAllByRole('tab');
        tabs[0]!.focus();
        expect(fireEvent.keyDown(tabs[0]!, { key: 'End' })).toBe(false);
        expectActiveTab(1);
        expect(onChange).toHaveBeenLastCalledWith('vrcc');
        expect(fireEvent.keyDown(tabs[1]!, { key: 'Home' })).toBe(false);
        expectActiveTab(0);
        expect(onChange).toHaveBeenLastCalledWith('vrchat');

        onChange.mockClear();
        fireEvent.keyDown(tabs[0]!, { key: 'Home' });
        expectActiveTab(0);
        expect(fireEvent.keyDown(tabs[0]!, { key: 'ArrowDown' })).toBe(true);
        expectActiveTab(0);
        expect(onChange).not.toHaveBeenCalled();
    });

    it('keeps selection controlled until the parent accepts the requested source', () => {
        const onChange = vi.fn();
        const { rerender } = render(
            <NotificationSourceCapsule
                value="vrchat"
                options={OPTIONS}
                onChange={onChange}
                label="Notification source"
            />
        );
        const tabs = screen.getAllByRole('tab');
        tabs[0]!.focus();
        fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' });
        expect(document.activeElement).toBe(tabs[1]);
        expect(onChange).toHaveBeenCalledWith('vrcc');
        expect(tabs[0]!.tabIndex).toBe(0);
        expect(tabs[1]!.tabIndex).toBe(-1);
        expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
        rerender(
            <NotificationSourceCapsule
                value="vrcc"
                options={OPTIONS}
                onChange={onChange}
                label="Notification source"
            />
        );
        expectActiveTab(1);
    });
});

describe('NotificationSourceCapsule indicator geometry', () => {
    let geometry: { left: number; width: number }[];
    let observers: {
        notify(): void;
        observe: ReturnType<typeof vi.fn>;
        disconnect: ReturnType<typeof vi.fn>;
    }[];

    beforeEach(() => {
        geometry = [
            { left: 4, width: 92 },
            { left: 100, width: 108 }
        ];
        observers = [];
        const buttonGeometry = (element: HTMLElement) => {
            const buttons =
                element.parentElement?.querySelectorAll('[role="tab"]');
            const index = Array.from(buttons ?? []).indexOf(element);
            return geometry[index];
        };
        vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(
            function (this: HTMLElement) {
                return buttonGeometry(this)?.left ?? 0;
            }
        );
        vi.spyOn(
            HTMLElement.prototype,
            'offsetWidth',
            'get'
        ).mockImplementation(function (this: HTMLElement) {
            return buttonGeometry(this)?.width ?? 0;
        });
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe = vi.fn();
                disconnect = vi.fn();
                constructor(callback: ResizeObserverCallback) {
                    observers.push({
                        observe: this.observe,
                        disconnect: this.disconnect,
                        notify: () =>
                            callback([], this as unknown as ResizeObserver)
                    });
                }
            }
        );
    });

    function expectIndicator(left: number, width: number) {
        const indicator = screen
            .getByRole('tablist')
            .querySelector<HTMLElement>('[aria-hidden="true"]');
        expect(indicator).not.toBeNull();
        expect(indicator?.style.left).toBe(`${left}px`);
        expect(indicator?.style.width).toBe(`${width}px`);
    }

    it('measures on mount and updates actual offsets on container and button resize', () => {
        const onChange = vi.fn();
        const { unmount } = render(
            <NotificationSourceCapsule
                value="vrcc"
                options={OPTIONS}
                onChange={onChange}
                label="Notification source"
            />
        );
        expectIndicator(100, 108);
        const observer = observers[0]!;
        expect(observer.observe.mock.calls.map(([element]) => element)).toEqual(
            [screen.getByRole('tablist'), ...screen.getAllByRole('tab')]
        );

        // 容器缩窄后的真实几何。
        geometry = [
            { left: 4, width: 72 },
            { left: 80, width: 86 }
        ];
        act(() => observer.notify());
        expectIndicator(80, 86);

        // 第一段内容变宽会移动第二段；容器本身不一定变宽。
        geometry[1] = { left: 118, width: 86 };
        act(() => observer.notify());
        expectIndicator(118, 86);
        expect(onChange).not.toHaveBeenCalled();
        unmount();
        expect(observer.disconnect).toHaveBeenCalledOnce();
    });

    it('remeasures translated labels without a resize notification or source change', () => {
        const onChange = vi.fn();
        const { rerender } = render(
            <NotificationSourceCapsule
                value="vrcc"
                options={OPTIONS}
                onChange={onChange}
                label="Notification source"
            />
        );
        expectIndicator(100, 108);
        geometry[1] = { left: 112, width: 136 };
        rerender(
            <NotificationSourceCapsule
                value="vrcc"
                options={[
                    { ...OPTIONS[0]!, label: 'VRChat 通知' },
                    { ...OPTIONS[1]!, label: '星遇同频' }
                ]}
                onChange={onChange}
                label="通知来源"
            />
        );
        expectIndicator(112, 136);
        expect(observers[0]!.disconnect).toHaveBeenCalledOnce();
        expect(
            screen
                .getByRole('tab', { name: '星遇同频' })
                .getAttribute('aria-selected')
        ).toBe('true');
        expect(onChange).not.toHaveBeenCalled();
    });

    it('remeasures unread count changes even when the option count stays the same', () => {
        const { rerender } = render(
            <NotificationSourceCapsule
                value="vrcc"
                options={OPTIONS}
                onChange={vi.fn()}
                label="Notification source"
            />
        );
        geometry[1] = { left: 120, width: 132 };
        rerender(
            <NotificationSourceCapsule
                value="vrcc"
                options={[
                    { ...OPTIONS[0]!, count: 100 },
                    { ...OPTIONS[1]!, count: 12 }
                ]}
                onChange={vi.fn()}
                label="Notification source"
            />
        );
        expectIndicator(120, 132);
    });

    it('remeasures selection changes and works without ResizeObserver', () => {
        vi.stubGlobal('ResizeObserver', undefined);
        const { rerender } = render(
            <NotificationSourceCapsule
                value="vrchat"
                options={OPTIONS}
                onChange={vi.fn()}
                label="Notification source"
            />
        );
        expectIndicator(4, 92);
        rerender(
            <NotificationSourceCapsule
                value="vrcc"
                options={OPTIONS}
                onChange={vi.fn()}
                label="Notification source"
            />
        );
        expectIndicator(100, 108);
    });
});
