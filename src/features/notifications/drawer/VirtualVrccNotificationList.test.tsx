// @vitest-environment jsdom
import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import {
    DropdownMenu,
    DropdownMenuTrigger,
    DropdownMenuContent,
    DropdownMenuItem
} from '@/ui/shadcn/dropdown-menu';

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

function Harness({
    rows,
    menu = false
}: {
    rows: NotificationRow[];
    menu?: boolean;
}) {
    const sections = sectionVrccNotifications(rows, 1793275200000).map(
        (section) => ({
            ...section,
            stacks: stackVrccNotifications(section.rows)
        })
    );
    const virtual = useVirtualVrccNotificationRows(sections, 'history');
    return (
        <div ref={virtual.viewportRef} data-testid="viewport">
            <VirtualVrccNotificationList
                virtual={virtual}
                renderDate={(section) => <h3>{section.key}</h3>}
                renderRow={(row) =>
                    menu ? (
                        <DropdownMenu>
                            <DropdownMenuTrigger>
                                {row.message}
                            </DropdownMenuTrigger>
                            <DropdownMenuContent>
                                <DropdownMenuItem>menu action</DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    ) : (
                        <button>{row.message}</button>
                    )
                }
            />
        </div>
    );
}
function longRows() {
    return Array.from({ length: 2000 }, (_, id) => ({
        id: String(id),
        source: 'vrcc',
        type: 'vrcc.notice',
        message: `message ${id}`,
        createdAt: '2026-10-29T12:00:00Z'
    }));
}
function viewportHeight() {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
}
async function scroll(top: number) {
    const viewport = screen.getByTestId('viewport');
    fireEvent.scroll(viewport, { target: { scrollTop: top } });
    await waitFor(() =>
        expect(
            document.querySelector('[data-virtual-notification-sticky]')
        ).not.toBeNull()
    );
}
it('mounts a bounded window of 2000 entries and retains the date when its original header unmounts', async () => {
    viewportHeight();
    const { container } = render(<Harness rows={longRows()} />);
    expect(
        container.querySelectorAll('[data-virtual-notification-key]').length
    ).toBeLessThan(25);
    expect(screen.queryByText('message 1999')).toBeNull();
    await scroll(10000);
    await waitFor(() => expect(screen.queryByText('message 0')).toBeNull());
    expect(
        container.querySelectorAll('[data-virtual-notification-key]').length
    ).toBeLessThan(25);
    expect(screen.getByRole('heading', { name: '2026-10-29' })).toBeTruthy();
    expect(
        container
            .querySelector('[data-virtual-notification-list]')
            ?.getAttribute('style')
    ).toContain('height');
});
it('restores expansion after a stack is really unmounted, with no parent toggle update', async () => {
    viewportHeight();
    const rows = [
        {
            id: 'a',
            source: 'vrcc',
            type: 'vrcc.notice',
            eventKind: 'cross',
            message: 'stack a',
            createdAt: '2026-10-29T12:00:00Z'
        },
        {
            id: 'b',
            source: 'vrcc',
            type: 'vrcc.notice',
            eventKind: 'cross',
            message: 'stack b',
            createdAt: '2026-10-29T12:00:00Z'
        },
        ...longRows()
    ];
    render(<Harness rows={rows} />);
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText('stack a')).toBeTruthy();
    await scroll(10000);
    await waitFor(() => expect(screen.queryByText('stack a')).toBeNull());
    fireEvent.scroll(screen.getByTestId('viewport'), {
        target: { scrollTop: 0 }
    });
    await waitFor(() =>
        expect(screen.getByRole('button', { expanded: true })).toBeTruthy()
    );
    expect(screen.getByText('stack a')).toBeTruthy();
});
it('keeps just the focused or open-popup row outside overscan, then releases it', async () => {
    viewportHeight();
    const { container } = render(<Harness rows={longRows()} />);
    const trigger = screen.getByText('message 0');
    act(() => trigger.focus());
    trigger.setAttribute('data-popup-open', '');
    await scroll(10000);
    expect(screen.getByText('message 0')).toBe(trigger);
    expect(
        container.querySelectorAll('[data-virtual-notification-key]').length
    ).toBeLessThan(26);
    act(() => trigger.blur());
    trigger.removeAttribute('data-popup-open');
    await waitFor(() => expect(screen.queryByText('message 0')).toBeNull());
});
it('remeasures row growth and preserves a surviving anchor when leading history is removed', async () => {
    viewportHeight();
    let rowHeight = 100;
    let resize!: () => void;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
        function (this: HTMLElement) {
            return this.hasAttribute('data-virtual-notification-key')
                ? rowHeight
                : 0;
        }
    );
    const callbacks: (() => void)[] = [];
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(callback: () => void) {
                callbacks.push(callback);
                resize = () => callbacks.forEach((cb) => cb());
            }
            observe() {}
            disconnect() {}
        }
    );
    const rows = longRows();
    const { rerender } = render(<Harness rows={rows} />);
    await scroll(1000);
    await waitFor(() => expect(screen.getByText('message 10')).toBeTruthy());
    const before = screen.getByTestId('viewport').scrollTop;
    rowHeight = 120;
    act(() => resize());
    expect(screen.getByTestId('viewport').scrollTop).toBeGreaterThan(before);
    rerender(<Harness rows={rows.slice(5)} />);
    expect(screen.getByTestId('viewport').scrollTop).toBeLessThan(before + 200);
});

it('documents the atomic stack boundary: expanding 250 same-event rows mounts its children', () => {
    viewportHeight();
    const rows = longRows()
        .slice(0, 250)
        .map((row) => ({
            ...row,
            source: 'vrcc',
            type: 'vrcc.notice',
            eventKind: 'cross'
        }));
    const { container } = render(<Harness rows={rows} />);
    expect(screen.queryByText('message 0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(
        container.querySelectorAll('[data-virtual-notification-key]')
    ).toHaveLength(2);
    expect(screen.getByText('message 249')).toBeTruthy();
    expect(screen.getAllByRole('button')).toHaveLength(251);
});

it('retains a real portaled menu in a 250-row stack and restores trigger focus', async () => {
    viewportHeight();
    const rows = longRows()
        .slice(0, 250)
        .map((row) => ({
            ...row,
            source: 'vrcc',
            type: 'vrcc.notice',
            eventKind: 'cross'
        }));
    render(<Harness rows={rows} menu />);
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    const trigger = screen.getByText('message 0');
    fireEvent.click(trigger);
    await waitFor(() =>
        expect(
            screen.getByRole('menuitem', { name: 'menu action' })
        ).toBeTruthy()
    );
    expect(trigger.hasAttribute('data-popup-open')).toBe(true);
    await scroll(100000);
    expect(screen.getByText('message 0')).toBe(trigger);
    expect(screen.getByRole('menuitem', { name: 'menu action' })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'menu action' }), {
        key: 'Escape'
    });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
});
