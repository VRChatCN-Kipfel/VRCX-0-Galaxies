// @vitest-environment jsdom
import {
    act,
    cleanup,
    fireEvent,
    render,
    screen
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';

const mocks = vi.hoisted(() => ({
    diagnostics: vi.fn(),
    retry: vi.fn(),
    historyRetry: vi.fn()
}));
vi.mock('./useNotificationDiagnostics', () => ({
    useNotificationDiagnostics: mocks.diagnostics
}));
const history = {
    rows: [],
    status: 'error',
    done: true,
    hasNewer: false,
    hasNewLatest: false,
    loadOlder: vi.fn(),
    loadNewer: vi.fn(),
    reloadLatest: vi.fn(),
    retry: mocks.historyRetry
};
vi.mock('./useVrccNotificationHistory', () => ({
    useVrccNotificationHistory: () => history
}));
vi.mock('./useVrchatNotificationHistory', () => ({
    useVrchatNotificationHistory: () => history
}));
vi.mock('./usePendingNotifications', () => ({
    usePendingNotifications: () => ({
        ...history,
        totalCount: 0,
        hasMore: false
    })
}));
vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));
vi.mock('react-i18next', async (original) => ({
    ...(await original<typeof import('react-i18next')>()),
    useTranslation: () => ({
        t: (key: string, options?: { count?: number }) =>
            key.endsWith('storage_anomaly_warning')
                ? `当前来源历史中有${options?.count}条异常存储行，已排除；数量不按搜索条件统计`
                : key
    })
}));
const data = {
    bySource: {
        vrchat: {
            nullCount: 1,
            nonintegerCount: 2,
            outofrangeCount: 3,
            totalCount: 6
        },
        vrcc: {
            nullCount: 2,
            nonintegerCount: 3,
            outofrangeCount: 4,
            totalCount: 9
        }
    },
    queriedAt: '2026-01-01T00:00:00.000Z'
};
function drawer(userId: string | undefined) {
    return (
        <NotificationDrawerList
            currentUserId={userId}
            categories={{
                friend: { unseen: [], recent: [] },
                group: { unseen: [], recent: [] },
                other: { unseen: [], recent: [] }
            }}
            canInviteFromCurrentLocation={false}
            onNavigateToTable={vi.fn()}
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
        />
    );
}
beforeEach(() => useVrcNotificationStore.setState({ isCenterOpen: true }));
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useVrcNotificationStore.setState({
        centerSource: 'vrchat',
        rows: [],
        isCenterOpen: false
    });
});
it('selects current-source physical counts even when history and pending loads fail', () => {
    mocks.diagnostics.mockReturnValue({
        data,
        status: 'ready',
        retry: mocks.retry
    });
    render(drawer('usr_a'));
    expect(screen.getByText(/有6条异常存储行/)).toBeTruthy();
    expect(mocks.diagnostics).toHaveBeenLastCalledWith(
        'usr_a',
        true,
        useVrcNotificationStore.getState().rows
    );
    act(() => useVrcNotificationStore.getState().setCenterSource('vrcc'));
    expect(screen.getByText(/有9条异常存储行/)).toBeTruthy();
    expect(screen.queryByText(/有6条异常存储行/)).toBeNull();
    expect(mocks.diagnostics).toHaveBeenLastCalledWith(
        'usr_a',
        true,
        useVrcNotificationStore.getState().rows
    );
});
it('diagnostics retry is separate from the other notification load retries', () => {
    mocks.diagnostics.mockReturnValue({
        data: null,
        status: 'error',
        retry: mocks.retry
    });
    render(drawer('usr_a'));
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.storage_diagnostics_retry'
        })
    );
    expect(mocks.retry).toHaveBeenCalledTimes(1);
    expect(mocks.historyRetry).not.toHaveBeenCalled();
    expect(
        screen.getByText(
            'side_panel.notification_center.storage_diagnostics_not_refreshed'
        )
    ).toBeTruthy();
});
it('gates diagnostics on closed-open-closed lifecycle even while the list stays mounted', () => {
    mocks.diagnostics.mockReturnValue({
        data,
        status: 'ready',
        retry: mocks.retry
    });
    useVrcNotificationStore.setState({ isCenterOpen: false });
    render(drawer('usr_a'));
    expect(mocks.diagnostics).toHaveBeenLastCalledWith(
        'usr_a',
        false,
        useVrcNotificationStore.getState().rows
    );
    expect(
        document.querySelector('[data-notification-diagnostics]')
    ).toBeNull();
    act(() => useVrcNotificationStore.setState({ isCenterOpen: true }));
    expect(mocks.diagnostics).toHaveBeenLastCalledWith(
        'usr_a',
        true,
        useVrcNotificationStore.getState().rows
    );
    expect(screen.getByText(/有6条异常存储行/)).toBeTruthy();
    act(() => useVrcNotificationStore.setState({ isCenterOpen: false }));
    expect(mocks.diagnostics).toHaveBeenLastCalledWith(
        'usr_a',
        false,
        useVrcNotificationStore.getState().rows
    );
    expect(
        document.querySelector('[data-notification-diagnostics]')
    ).toBeNull();
});

it('does not display account diagnostics without an owner', () => {
    mocks.diagnostics.mockReturnValue({
        data,
        status: 'ready',
        retry: mocks.retry
    });
    render(drawer(undefined));
    expect(mocks.diagnostics).toHaveBeenLastCalledWith(
        undefined,
        false,
        useVrcNotificationStore.getState().rows
    );
    expect(
        document.querySelector('[data-notification-diagnostics]')
    ).toBeNull();
});
