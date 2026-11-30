// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';
import type { NotificationCategories } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';

vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));

afterEach(() => {
    // 翻页状态是全局 store 的：每个用例自己设，跑完必须还原。
    useVrcNotificationStore.setState({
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
        onIgnoreNotificationLocally: vi.fn(),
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
                    onIgnoreNotificationLocally: vi.fn(),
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

    it('shows a spinner line while an older page is loading', () => {
        useVrcNotificationStore.setState({ historyStatus: 'loading' });
        renderDrawer([activity('not_reply_1', 3)]);

        expect(
            screen.getByText('side_panel.notification_center.loading_older')
        ).toBeTruthy();
        expect(
            screen.queryByText('side_panel.notification_center.no_more_history')
        ).toBeNull();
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
});
