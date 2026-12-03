// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';
import type { NotificationCategories } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';

const history = vi.hoisted(() => ({
    rows: [] as NotificationRow[],
    status: 'ready',
    done: false,
    hasNewer: false,
    hasNewLatest: false,
    loadOlder: vi.fn(),
    loadNewer: vi.fn(),
    reloadLatest: vi.fn(),
    retry: vi.fn()
}));
vi.mock('./useVrccNotificationHistory', () => ({
    useVrccNotificationHistory: () => history
}));

const pending = vi.hoisted(() => ({
    rows: [] as NotificationRow[],
    totalCount: 0,
    status: 'ready',
    hasMore: false,
    hasNewer: false,
    loadOlder: vi.fn(),
    loadNewer: vi.fn(),
    reloadLatest: vi.fn(),
    retry: vi.fn()
}));
vi.mock('./usePendingNotifications', () => ({
    usePendingNotifications: () => pending
}));

vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));

const rowRenders = vi.hoisted(() => ({ ids: [] as string[] }));

vi.mock('./notificationDrawerRowUtils', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('./notificationDrawerRowUtils')>();
    return {
        ...actual,
        getNotificationTypeLabel: (
            ...args: Parameters<typeof actual.getNotificationTypeLabel>
        ) => {
            rowRenders.ids.push(String(args[0]?.id));
            return actual.getNotificationTypeLabel(...args);
        }
    };
});

afterEach(() => {
    pending.rows = [];
    pending.totalCount = 0;
    pending.status = 'ready';
    pending.hasMore = false;
    pending.hasNewer = false;
    history.rows = [];
    history.status = 'ready';
    history.done = false;
    vi.unstubAllGlobals();
    history.hasNewer = false;
    history.hasNewLatest = false;
    vi.clearAllMocks();
    rowRenders.ids.length = 0;
    // 翻页状态是全局 store 的：每个用例自己设，跑完必须还原。
    useVrcNotificationStore.setState({
        centerSource: 'vrchat',
        historyStatus: 'idle',
        rows: [],
        unseenCount: 0,
        vrccUnseenCount: 0
    });
    cleanup();
});

function handlers() {
    return {
        onAcceptFriendRequest: vi.fn(),
        onAcceptRequestInvite: vi.fn(),
        onDeleteNotification: vi.fn(),
        onHideNotification: vi.fn(),
        onJoinQueueReady: vi.fn(),
        onMarkSeen: vi.fn(),
        onSendInviteResponseWithMessage: vi.fn(),
        onSendNotificationResponse: vi.fn()
    };
}

const RESPONSE_KEY = 'inviteResponse:*';

function activity(
    id: string,
    minute: number,
    type = 'inviteResponse',
    groupKey = RESPONSE_KEY
): NotificationRow {
    return {
        id,
        type,
        version: 1,
        senderUserId: 'usr_alice',
        senderUsername: 'Alice',
        message: `reply ${id}`,
        seen: false,
        createdAt: `2026-10-29T10:${String(minute).padStart(2, '0')}:00.000Z`,
        groupKey
    };
}

function renderDrawer(
    unseen: NotificationRow[],
    recent: NotificationRow[] = []
) {
    const categories: NotificationCategories = {
        friend: { unseen, recent },
        group: { unseen: [], recent: [] },
        other: { unseen: [], recent: [] }
    };
    render(
        <NotificationDrawerList
            categories={categories}
            canInviteFromCurrentLocation={false}
            handlers={handlers()}
            onNavigateToTable={vi.fn()}
        />
    );
}

describe('NotificationDrawerList', () => {
    it('uses the requested source before mounting and responds to store source changes', () => {
        useVrcNotificationStore.getState().setCenterSource('vrcc');
        renderDrawer([activity('not_reply_1', 3)]);
        expect(
            screen
                .getByRole('tab', { name: 'vrcc.title' })
                .getAttribute('aria-selected')
        ).toBe('true');
        expect(screen.queryByText('reply not_reply_1')).toBeNull();
        expect(
            document.querySelector(
                '[data-tour="notification-center-source"] [role="tablist"]'
            )
        ).toBeTruthy();
        expect(
            document.querySelector(
                '[data-tour="notification-center-filters"] [role="group"]'
            )
        ).toBeTruthy();
        fireEvent.click(screen.getByRole('tab', { name: 'VRChat' }));
        expect(useVrcNotificationStore.getState().centerSource).toBe('vrchat');
        expect(screen.getByText('reply not_reply_1')).toBeTruthy();
    });
    it('shows the full notification history link when the drawer is empty', () => {
        const categories: NotificationCategories = {
            friend: { unseen: [], recent: [] },
            group: { unseen: [], recent: [] },
            other: { unseen: [], recent: [] }
        };
        const onNavigateToTable = vi.fn();

        render(
            <NotificationDrawerList
                categories={categories}
                canInviteFromCurrentLocation={false}
                handlers={{
                    onAcceptFriendRequest: vi.fn(),
                    onAcceptRequestInvite: vi.fn(),
                    onDeleteNotification: vi.fn(),
                    onHideNotification: vi.fn(),
                    onJoinQueueReady: vi.fn(),
                    onMarkSeen: vi.fn(),
                    onSendInviteResponseWithMessage: vi.fn(),
                    onSendNotificationResponse: vi.fn()
                }}
                onNavigateToTable={onNavigateToTable}
            />
        );

        expect(
            screen.getByText(
                'side_panel.notification_center.no_new_notifications'
            )
        ).toBeTruthy();

        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.view_more'
            })
        );
        expect(onNavigateToTable).toHaveBeenCalledTimes(1);
    });

    it('switches between the VRChat and VRCC panes with the source capsule', () => {
        renderDrawer([activity('not_reply_1', 3)]);
        expect(screen.getByText('reply not_reply_1')).toBeTruthy();

        fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));

        expect(screen.getByText('vrcc.notifications.empty')).toBeTruthy();
        expect(screen.queryByText('reply not_reply_1')).toBeNull();
    });

    /** VRCC 栏读本地表里属于站外的行；VRChat 栏看不到它们。 */
    it('renders out-of-app rows in the VRCC pane only', () => {
        useVrcNotificationStore.setState({
            rows: [
                {
                    id: 'vrcc_12',
                    type: 'vrcc.notice',
                    version: 2,
                    seen: false,
                    message: '有颗星连了你',
                    createdAt: '2026-10-29T10:00:00.000Z'
                }
            ]
        });
        renderDrawer([activity('not_reply_1', 3)]);

        expect(screen.queryByText('有颗星连了你')).toBeNull();

        fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));

        expect(screen.getByText('有颗星连了你')).toBeTruthy();
        expect(screen.queryByText('reply not_reply_1')).toBeNull();
    });

    it('filters only the source rows, preserves counts and restores the selection across sources', () => {
        const rows = [
            {
                ...activity('vrcc_n_1', 3, 'vrcc.note.map', ''),
                message: 'world reminder'
            },
            {
                ...activity('vrcc_n_2', 2, 'vrcc.note.mutual', ''),
                message: 'mutual reminder'
            },
            {
                ...activity('vrcc_n_3', 1, 'vrcc.notice', ''),
                message: 'crossing without typed kind'
            }
        ];
        useVrcNotificationStore.setState({
            rows,
            unseenCount: 4,
            vrccUnseenCount: 3
        });
        renderDrawer([activity('not_reply_1', 3)]);
        expect(
            screen.queryByRole('group', {
                name: 'side_panel.notification_center.vrcc_filter.label'
            })
        ).toBeNull();
        fireEvent.click(screen.getByRole('tab', { name: /vrcc\.title\s*3/ }));
        expect(screen.getByText('world reminder')).toBeTruthy();
        expect(screen.getByText('mutual reminder')).toBeTruthy();
        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.maps'
            })
        );
        expect(screen.getByText('world reminder')).toBeTruthy();
        expect(screen.queryByText('mutual reminder')).toBeNull();
        expect(
            screen.getByRole('tab', { name: /vrcc\.title\s*3/ })
        ).toBeTruthy();
        expect(useVrcNotificationStore.getState().rows).toEqual(rows);
        fireEvent.click(screen.getByRole('tab', { name: /VRChat\s*1/ }));
        expect(screen.getByText('reply not_reply_1')).toBeTruthy();
        fireEvent.click(screen.getByRole('tab', { name: /vrcc\.title\s*3/ }));
        expect(
            screen
                .getByRole('button', {
                    name: 'side_panel.notification_center.vrcc_filter.maps'
                })
                .getAttribute('aria-pressed')
        ).toBe('true');
        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.feed'
            })
        );
        expect(
            screen.getByText('side_panel.notification_center.vrcc_filter.empty')
        ).toBeTruthy();
        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.other'
            })
        );
        expect(screen.getByText('crossing without typed kind')).toBeTruthy();
        expect(screen.queryByText('world reminder')).toBeNull();
    });

    it('expands same-day event stacks while keeping different dates separate', () => {
        const rows = [1, 2, 3].map((id) => ({
            id: `vrcc_${id}`,
            type: 'vrcc.notice',
            message: '刚刚有一颗星和你星轨相交。',
            createdAt:
                id === 3 ? '2026-10-28T12:00:00Z' : '2026-10-29T12:00:00Z',
            seen: id === 2
        }));
        useVrcNotificationStore.setState({ rows });
        renderDrawer([]);
        fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));
        expect(screen.getAllByText('刚刚有一颗星和你星轨相交。')).toHaveLength(
            1
        );
        const summary = screen.getByRole('button', {
            expanded: false,
            name: /view.notification.filters.vrcc.cross/
        });
        fireEvent.click(summary);
        expect(screen.getAllByText('刚刚有一颗星和你星轨相交。')).toHaveLength(
            3
        );
        expect(summary.getAttribute('aria-expanded')).toBe('true');
        expect(useVrcNotificationStore.getState().rows).toEqual(rows);
        fireEvent.click(summary);
        expect(screen.getAllByText('刚刚有一颗星和你星轨相交。')).toHaveLength(
            1
        );
    });

    it('renders sticky date sections in the source pane and recomputes them after filtering', () => {
        const today = new Date();
        today.setHours(12, 0, 0, 0);
        const yesterday = new Date(today);
        yesterday.setDate(yesterday.getDate() - 1);
        useVrcNotificationStore.setState({
            rows: [
                {
                    id: 'vrcc_n_today',
                    type: 'vrcc.note.map',
                    message: 'today world',
                    createdAt: today.toISOString()
                },
                {
                    id: 'vrcc_n_yesterday',
                    type: 'vrcc.note.mutual',
                    message: 'yesterday relationship',
                    createdAt: yesterday.toISOString()
                }
            ]
        });
        renderDrawer([]);
        fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));
        expect(
            screen.getByRole('heading', {
                name: 'view.notification.feed.today'
            }).className
        ).toContain('sticky');
        expect(
            screen.getByRole('heading', {
                name: 'view.notification.feed.yesterday'
            })
        ).toBeTruthy();
        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.maps'
            })
        );
        expect(
            screen.queryByRole('heading', {
                name: 'view.notification.feed.yesterday'
            })
        ).toBeNull();
        expect(screen.getByText('today world')).toBeTruthy();
    });

    it('marks the end of the history once paging runs out of older rows', () => {
        useVrcNotificationStore.setState({ historyStatus: 'done' });
        renderDrawer([activity('not_reply_1', 3)]);

        expect(
            screen.getByText('side_panel.notification_center.no_more_history')
        ).toBeTruthy();
        expect(
            screen.queryByText('side_panel.notification_center.loading_older')
        ).toBeNull();
    });

    it('does not consume the legacy store paging status in the local fallback', () => {
        useVrcNotificationStore.setState({ historyStatus: 'loading' });
        renderDrawer([activity('not_reply_1', 3)]);

        expect(
            screen.queryByText('side_panel.notification_center.loading_older')
        ).toBeNull();
        expect(
            screen.getByText('side_panel.notification_center.no_more_history')
        ).toBeTruthy();
    });

    it('folds adjacent grouped rows into one expandable summary without changing bucket counts', () => {
        renderDrawer([activity('not_reply_1', 3), activity('not_reply_2', 2)]);

        expect(screen.getByText('(2)')).toBeTruthy();
        expect(
            screen.getByText('view.notification.feed.group.from_actor')
        ).toBeTruthy();
        expect(screen.queryByText('reply not_reply_1')).toBeNull();

        const summary = screen.getByRole('button', { expanded: false });
        fireEvent.click(summary);

        expect(summary.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('reply not_reply_1')).toBeTruthy();
        expect(screen.getByText('reply not_reply_2')).toBeTruthy();
        expect(screen.getByText('(2)')).toBeTruthy();

        fireEvent.click(summary);
        expect(screen.queryByText('reply not_reply_1')).toBeNull();
    });

    it('gathers unseen rows of the same group key across other rows', () => {
        renderDrawer([
            activity('not_reply_1', 5),
            activity('not_message', 4, 'message', ''),
            activity('not_reply_2', 3)
        ]);

        const [summary] = screen.getAllByRole('button', { expanded: false });
        expect(screen.getByText('reply not_message')).toBeTruthy();
        expect(screen.queryByText('reply not_reply_2')).toBeNull();

        fireEvent.click(summary);
        expect(screen.getByText('reply not_reply_1')).toBeTruthy();
        expect(screen.getByText('reply not_reply_2')).toBeTruthy();
    });

    it('expands separated runs of seen rows with the same group key independently', () => {
        renderDrawer(
            [],
            [
                activity('not_reply_1', 5),
                activity('not_reply_2', 4),
                activity('not_message', 3, 'message', ''),
                activity('not_reply_3', 2),
                activity('not_reply_4', 1)
            ]
        );

        expect(screen.getByText('(5)')).toBeTruthy();
        const [first, second] = screen.getAllByRole('button', {
            expanded: false
        });
        fireEvent.click(first);

        expect(first.getAttribute('aria-expanded')).toBe('true');
        expect(second.getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByText('reply not_reply_1')).toBeTruthy();
        expect(screen.queryByText('reply not_reply_3')).toBeNull();
    });

    it('re-renders only the changed row when the drawer re-renders with new handlers and rows', () => {
        const first = activity('n1', 1, 'friendRequest', 'a');
        const second = activity('n2', 2, 'friendRequest', 'b');
        const categories = (
            rows: NotificationRow[]
        ): NotificationCategories => ({
            friend: { unseen: rows, recent: [] },
            group: { unseen: [], recent: [] },
            other: { unseen: [], recent: [] }
        });
        const view = render(
            <NotificationDrawerList
                categories={categories([first, second])}
                canInviteFromCurrentLocation={false}
                handlers={handlers()}
                onNavigateToTable={vi.fn()}
            />
        );
        rowRenders.ids.length = 0;

        view.rerender(
            <NotificationDrawerList
                categories={categories([
                    first,
                    { ...second, message: 'edited' }
                ])}
                canInviteFromCurrentLocation={false}
                handlers={handlers()}
                onNavigateToTable={vi.fn()}
            />
        );

        expect(rowRenders.ids).toEqual(['n2']);
    });
});

it('uses only the owned history window and exposes previous/latest recovery', () => {
    history.rows = [
        { id: 'window', type: 'vrcc.notice', message: 'owned window' }
    ];
    history.hasNewer = true;
    history.hasNewLatest = true;
    useVrcNotificationStore.setState({
        rows: [{ id: 'store', type: 'vrcc.notice', message: 'outside window' }]
    });
    render(
        <NotificationDrawerList
            categories={{
                friend: { unseen: [], recent: [] },
                group: { unseen: [], recent: [] },
                other: { unseen: [], recent: [] }
            }}
            currentUserId="usr_test"
            canInviteFromCurrentLocation={false}
            handlers={handlers()}
            onNavigateToTable={vi.fn()}
        />
    );
    fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));
    expect(screen.getByText('owned window')).toBeTruthy();
    expect(screen.queryByText('outside window')).toBeNull();
    const searchInput = screen.getByRole('textbox', {
        name: 'side_panel.notification_center.vrcc_filter.search'
    });
    fireEvent.change(searchInput, { target: { value: 'owned' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    fireEvent.click(
        screen.getByRole('button', { name: 'table.pagination.previous' })
    );
    expect(history.loadNewer).toHaveBeenCalledTimes(1);
    const viewport = document.querySelector(
        '[data-notification-scroll-viewport]'
    )!;
    viewport.scrollTop = 300;
    fireEvent.click(
        screen.getByRole('button', { name: 'view.friend_log.latest' })
    );
    expect(history.reloadLatest).toHaveBeenCalledTimes(1);
    expect(viewport.scrollTop).toBe(0);
});

function ownedDrawerProps() {
    return {
        categories: {
            friend: { unseen: [], recent: [] },
            group: { unseen: [], recent: [] },
            other: { unseen: [], recent: [] }
        },
        currentUserId: 'usr_test',
        canInviteFromCurrentLocation: false,
        handlers: handlers(),
        onNavigateToTable: vi.fn()
    };
}

describe('logged-in VRChat empty state', () => {
    const emptyKey = 'side_panel.notification_center.no_new_notifications';

    it('shows no new notifications only after both empty queries are ready and history is exhausted', () => {
        history.done = true;
        const props = ownedDrawerProps();
        const { rerender } = render(<NotificationDrawerList {...props} />);
        expect(screen.getByText(emptyKey)).toBeTruthy();
        expect(document.querySelector('[data-pending-total]')).toBeNull();
        expect(document.querySelector('[data-pending-controls]')).toBeNull();
        expect(document.querySelector('[data-virtual-vrchat-list]')).toBeNull();
        for (const status of ['loading', 'error']) {
            pending.status = status;
            rerender(<NotificationDrawerList {...props} />);
            expect(screen.queryByText(emptyKey)).toBeNull();
            pending.status = 'ready';
            history.status = status;
            rerender(<NotificationDrawerList {...props} />);
            expect(screen.queryByText(emptyKey)).toBeNull();
            history.status = 'ready';
        }
        history.done = false;
        rerender(<NotificationDrawerList {...props} />);
        expect(screen.queryByText(emptyKey)).toBeNull();
    });

    it.each(['loading', 'error'])(
        'retains pending %s recovery without claiming an empty drawer',
        (status) => {
            history.done = true;
            pending.status = status;
            render(<NotificationDrawerList {...ownedDrawerProps()} />);
            expect(screen.queryByText(emptyKey)).toBeNull();
            expect(
                document.querySelector('[data-pending-controls]')
            ).toBeTruthy();
            expect(
                screen.queryByText(
                    'side_panel.notification_center.no_more_history'
                )
            ).toBeNull();
            if (status === 'loading') {
                expect(screen.getByRole('status').textContent).toBe(
                    'side_panel.notification_center.loading_older'
                );
            } else {
                const retry = screen.getByRole('button', {
                    name: /view.friend_log.load_older_failed.*common.actions.refresh/
                });
                fireEvent.click(retry);
                expect(pending.retry).toHaveBeenCalledTimes(1);
                expect(history.retry).not.toHaveBeenCalled();
            }
        }
    );

    it('omits the ready zero pending section while rendering history rows', () => {
        history.rows = [activity('history_only', 3, 'message', '')];
        history.done = true;
        render(<NotificationDrawerList {...ownedDrawerProps()} />);
        expect(screen.getByText('reply history_only')).toBeTruthy();
        expect(document.querySelector('[data-pending-total]')).toBeNull();
        expect(document.querySelector('[data-pending-controls]')).toBeNull();
        expect(screen.queryByText(emptyKey)).toBeNull();
    });

    it.each([
        { totalCount: 1, rows: [] },
        { totalCount: 0, rows: [activity('pending_visible', 3, 'message', '')] }
    ])(
        'retains pending when count or visible rows are nonzero: %j',
        (state) => {
            Object.assign(pending, state);
            history.done = true;
            render(<NotificationDrawerList {...ownedDrawerProps()} />);
            expect(document.querySelector('[data-pending-total]')).toBeTruthy();
            expect(screen.queryByText(emptyKey)).toBeNull();
            if (state.rows.length)
                expect(screen.getByText('reply pending_visible')).toBeTruthy();
        }
    );
});

it('bounds sparse-filter observer initial callbacks across raw history window changes', () => {
    let callback!: IntersectionObserverCallback;
    const observe = vi.fn();
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            constructor(cb: IntersectionObserverCallback) {
                callback = cb;
            }
            observe = observe;
            disconnect() {}
        }
    );
    const initialCallback = () =>
        act(() => {
            callback(
                [{ isIntersecting: true } as IntersectionObserverEntry],
                {} as IntersectionObserver
            );
        });
    useVrcNotificationStore.getState().setCenterSource('vrcc');
    const props = ownedDrawerProps();
    const sparsePage = (page: number) => [
        ...Array.from({ length: 49 }, (_, i) => ({
            id: `other_${page}_${i}`,
            type: 'vrcc.note.mutual',
            message: 'other'
        })),
        { id: `match_${page}`, type: 'vrcc.note.map', message: 'one match' }
    ];
    history.rows = sparsePage(0);
    const { rerender } = render(<NotificationDrawerList {...props} />);
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.vrcc_filter.maps'
        })
    );
    // Simulate the IO initial callback after each replacement raw page. The
    // client category result stays at one row; it must never renew the budget.
    for (let page = 1; page <= 12; page += 1) {
        initialCallback();
        history.rows = sparsePage(page);
        rerender(<NotificationDrawerList {...props} />);
    }
    expect(observe.mock.calls.length).toBeGreaterThan(12);
    expect(history.loadOlder).toHaveBeenCalledTimes(5);
    expect(screen.getByText('one match')).toBeTruthy();
    const viewport = document.querySelector(
        '[data-notification-scroll-viewport]'
    )!;
    // Browser/virtualizer layout adjustments are not user reactivation.
    viewport.scrollTop = 100;
    fireEvent.scroll(viewport);
    initialCallback();
    expect(history.loadOlder).toHaveBeenCalledTimes(5);
    fireEvent.wheel(viewport);
    fireEvent.scroll(viewport);
    initialCallback();
    expect(history.loadOlder).toHaveBeenCalledTimes(5);
    viewport.scrollTop = 200;
    fireEvent.scroll(viewport);
    for (let i = 0; i < 12; i += 1) initialCallback();
    expect(history.loadOlder).toHaveBeenCalledTimes(10);
    // Explicit continuation exists even when the current filter has a match.
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.loading_older'
        })
    );
    for (let i = 0; i < 12; i += 1) initialCallback();
    expect(history.loadOlder).toHaveBeenCalledTimes(15);
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.vrcc_filter.feed'
        })
    );
    for (let i = 0; i < 12; i += 1) initialCallback();
    expect(history.loadOlder).toHaveBeenCalledTimes(20);
});

it.each(['ready', 'loading', 'error'])(
    'does not claim an empty category/search is exhausted while history is %s and not done',
    (status) => {
        useVrcNotificationStore.getState().setCenterSource('vrcc');
        history.status = status;
        const props = ownedDrawerProps();
        const { rerender } = render(<NotificationDrawerList {...props} />);
        expect(screen.queryByText('vrcc.notifications.empty')).toBeNull();
        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.maps'
            })
        );
        expect(
            screen.queryByText(
                'side_panel.notification_center.vrcc_filter.empty'
            )
        ).toBeNull();
        const searchInput = screen.getByRole('textbox', {
            name: 'side_panel.notification_center.vrcc_filter.search'
        });
        fireEvent.change(searchInput, { target: { value: 'missing' } });
        fireEvent.keyDown(searchInput, { key: 'Enter' });
        expect(
            screen.queryByText(
                'side_panel.notification_center.vrcc_filter.search_empty'
            )
        ).toBeNull();
        expect(
            screen.queryByText('side_panel.notification_center.no_more_history')
        ).toBeNull();
        if (status === 'ready')
            expect(
                screen.getByRole('button', {
                    name: 'side_panel.notification_center.loading_older'
                })
            ).toBeTruthy();
        if (status === 'loading')
            expect(screen.getByRole('status')).toBeTruthy();
        history.status = 'ready';
        history.done = true;
        rerender(<NotificationDrawerList {...props} />);
        expect(
            screen.getByText(
                'side_panel.notification_center.vrcc_filter.search_empty'
            )
        ).toBeTruthy();
        expect(
            screen.queryByRole('button', {
                name: 'side_panel.notification_center.loading_older'
            })
        ).toBeNull();
    }
);

it('bounds empty-filter automatic page probes, supports manual continuation and disables recovery while loading', () => {
    let callback!: IntersectionObserverCallback;
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            constructor(cb: IntersectionObserverCallback) {
                callback = cb;
            }
            observe() {}
            disconnect() {}
        }
    );
    history.hasNewer = true;
    const props = {
        categories: {
            friend: { unseen: [], recent: [] },
            group: { unseen: [], recent: [] },
            other: { unseen: [], recent: [] }
        },
        currentUserId: 'usr_test',
        canInviteFromCurrentLocation: false,
        handlers: handlers(),
        onNavigateToTable: vi.fn()
    };
    const { rerender } = render(<NotificationDrawerList {...props} />);
    fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));
    for (let page = 0; page < 12; page += 1)
        callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            {} as IntersectionObserver
        );
    expect(history.loadOlder).toHaveBeenCalledTimes(5);
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.loading_older'
        })
    );
    expect(history.loadOlder).toHaveBeenCalledTimes(6);
    history.status = 'loading';
    rerender(<NotificationDrawerList {...props} />);
    expect(
        (
            screen.getByRole('button', {
                name: 'table.pagination.previous'
            }) as HTMLButtonElement
        ).disabled
    ).toBe(true);
    expect(
        (
            screen.getByRole('button', {
                name: 'view.friend_log.latest'
            }) as HTMLButtonElement
        ).disabled
    ).toBe(true);
    history.status = 'ready';
    history.done = true;
    rerender(<NotificationDrawerList {...props} />);
    expect(
        screen.queryByRole('button', {
            name: 'side_panel.notification_center.loading_older'
        })
    ).toBeNull();
});
