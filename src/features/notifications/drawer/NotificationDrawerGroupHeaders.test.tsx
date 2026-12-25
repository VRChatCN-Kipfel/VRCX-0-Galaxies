// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import zhCN from '@/localization/zh-CN.json';
import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { resetVrcNotificationState } from '@/services/vrcNotificationService';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';

const state = vi.hoisted(() => ({
    pendingRows: [] as NotificationRow[],
    pendingTotal: 0,
    historyRows: [] as NotificationRow[]
}));
vi.mock('react-i18next', async (importOriginal) => {
    const actual = await importOriginal<typeof import('react-i18next')>();
    return {
        ...actual,
        useTranslation: () => ({
            t: (key: string) => {
                const labels = zhCN.side_panel.notification_center;
                if (key === 'side_panel.notification_center.group_pending')
                    return labels.group_pending;
                if (
                    key ===
                    'side_panel.notification_center.group_action_history'
                )
                    return labels.group_action_history;
                return key;
            }
        })
    };
});
vi.mock('./usePendingNotifications', () => ({
    usePendingNotifications: () => ({
        rows: state.pendingRows,
        totalCount: state.pendingTotal,
        status: 'ready',
        hasMore: false,
        hasNewer: false
    })
}));
vi.mock('./useVrchatNotificationHistory', () => ({
    useVrchatNotificationHistory: () => ({
        rows: state.historyRows,
        status: 'ready',
        done: true,
        hasNewer: false,
        hasNewLatest: false
    })
}));
vi.mock('./useVrccNotificationHistory', () => ({
    useVrccNotificationHistory: () => ({
        rows: [],
        status: 'ready',
        done: true
    })
}));
vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));
vi.mock('./NotificationDrawerRow', () => ({
    NotificationDrawerRow: ({
        notification
    }: {
        notification: NotificationRow;
    }) => <div>{notification.message}</div>
}));

const noop = vi.fn();
const props = {
    categories: {
        friend: { unseen: [], recent: [] },
        group: { unseen: [], recent: [] },
        other: { unseen: [], recent: [] }
    },
    currentUserId: 'usr_headers',
    canInviteFromCurrentLocation: false,
    onNavigateToTable: noop,
    handlers: {
        onAcceptFriendRequest: noop,
        onAcceptRequestInvite: noop,
        onDeleteNotification: noop,
        onHideNotification: noop,
        onJoinQueueReady: noop,
        onMarkSeen: noop,
        onOpenGroupModeration: noop,
        onSendInviteResponseWithMessage: noop,
        onSendNotificationResponse: noop
    }
};
function row(id: string, expired = false): NotificationRow {
    return {
        id,
        type: 'invite',
        message: id,
        version: 1,
        seen: true,
        expired,
        createdAt: '2026-10-29T12:00:00.000Z',
        groupKey: 'invite:*'
    };
}
afterEach(() => {
    cleanup();
    state.pendingRows = [];
    state.pendingTotal = 0;
    state.historyRows = [];
    resetVrcNotificationState();
    vi.clearAllMocks();
});

it('shows distinct pending and action-history titles with global vs deduplicated raw-row counts, even when folded', () => {
    state.pendingRows = [row('pending_1'), row('pending_2')];
    state.pendingTotal = 601;
    state.historyRows = [
        state.pendingRows[0],
        row('history_1', true),
        row('history_2', true)
    ];
    useVrcNotificationStore.setState({ unseenCount: 9, vrccUnseenCount: 4 });
    render(<NotificationDrawerList {...props} />);

    const pendingHeader = screen.getByText('需要处理').parentElement!;
    const historyHeader = screen.getByText('交互记录').parentElement!;
    expect(pendingHeader.textContent).toBe('需要处理(601)');
    expect(pendingHeader.getAttribute('data-pending-total')).toBe('601');
    expect(historyHeader.textContent).toBe('交互记录(2)');
    expect(historyHeader.hasAttribute('data-pending-total')).toBe(false);
    expect(
        screen.queryByText('side_panel.notification_center.group_action')
    ).toBeNull();
    const summaries = screen.getAllByRole('button', { expanded: false });
    expect(summaries).toHaveLength(2);
    summaries.forEach((summary) => fireEvent.click(summary));
    expect(screen.getAllByText('pending_1')).toHaveLength(1);
    expect(screen.getByText('history_1')).toBeTruthy();
    expect(screen.getByText('history_2')).toBeTruthy();
    expect(pendingHeader.textContent).toBe('需要处理(601)');
    expect(historyHeader.textContent).toBe('交互记录(2)');
    expect(useVrcNotificationStore.getState().unseenCount).toBe(9);
    expect(useVrcNotificationStore.getState().vrccUnseenCount).toBe(4);
});

it('deduplicates pending IDs without normalizing strings and refreshes on pending window replacement', () => {
    const entry = (id: string, message: string): NotificationRow => ({
        ...row(id, true),
        groupKey: '',
        message
    });
    state.pendingRows = [
        entry('1', 'pending one'),
        entry('Case', 'pending case')
    ];
    state.pendingTotal = 2;
    state.historyRows = [
        entry('1', 'history duplicate'),
        entry('01', 'history leading zero'),
        entry('case', 'history lowercase'),
        entry('unique', 'history old value'),
        entry('unique', 'history latest value')
    ];
    const historyRows = state.historyRows;
    const { rerender } = render(<NotificationDrawerList {...props} />);
    expect(screen.queryByText('history duplicate')).toBeNull();
    expect(screen.getByText('history leading zero')).toBeTruthy();
    expect(screen.getByText('history lowercase')).toBeTruthy();
    expect(screen.queryByText('history old value')).toBeNull();
    expect(screen.getByText('history latest value')).toBeTruthy();
    expect(screen.getByText('交互记录').parentElement!.textContent).toBe(
        '交互记录(3)'
    );

    // History keeps its reference: replacing pending alone must refresh the Set.
    state.pendingRows = [entry('01', 'pending leading zero')];
    state.pendingTotal = 1;
    rerender(<NotificationDrawerList {...props} />);
    expect(state.historyRows).toBe(historyRows);
    expect(screen.getByText('history duplicate')).toBeTruthy();
    expect(screen.queryByText('history leading zero')).toBeNull();
    expect(screen.getByText('history lowercase')).toBeTruthy();
    expect(screen.getByText('交互记录').parentElement!.textContent).toBe(
        '交互记录(3)'
    );
});

it('keeps action history labeled as history when pending is empty, and updates each count independently', () => {
    state.historyRows = [row('history_1', true), row('history_2', true)];
    const { rerender } = render(<NotificationDrawerList {...props} />);
    expect(screen.queryByText('需要处理')).toBeNull();
    expect(screen.getByText('交互记录').parentElement!.textContent).toBe(
        '交互记录(2)'
    );

    state.pendingRows = [row('pending_3')];
    state.pendingTotal = 599;
    state.historyRows = [state.pendingRows[0], row('history_1', true)];
    rerender(<NotificationDrawerList {...props} />);
    expect(screen.getByText('需要处理').parentElement!.textContent).toBe(
        '需要处理(599)'
    );
    expect(screen.getByText('交互记录').parentElement!.textContent).toBe(
        '交互记录(1)'
    );
});
