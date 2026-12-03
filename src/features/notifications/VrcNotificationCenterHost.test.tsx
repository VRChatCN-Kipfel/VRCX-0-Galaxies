// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    source: 'vrcc' as 'vrchat' | 'vrcc',
    unseenCount: 1,
    vrccUnseenCount: 1,
    pendingInviteCount: 0,
    progress: null as null | { done: number; total: number },
    markAll: vi.fn(),
    recent: vi.fn(),
    sync: vi.fn(),
    refresh: vi.fn()
}));
vi.mock('react-i18next', async (importOriginal) => ({
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/state/vrcNotificationStore', async (importOriginal) => {
    const original =
        await importOriginal<typeof import('@/state/vrcNotificationStore')>();
    return {
        ...original,
        useVrcNotificationStore: (
            selector: (state: Record<string, unknown>) => unknown
        ) =>
            selector({
                isCenterOpen: true,
                centerSource: mocks.source,
                categories: {},
                unseenCount: mocks.unseenCount,
                vrccUnseenCount: mocks.vrccUnseenCount,
                pendingInviteCount: mocks.pendingInviteCount,
                markAllSeenProgress: mocks.progress,
                loadStatus: 'ready',
                detail: '',
                setCenterOpen: vi.fn(),
                refreshForCurrentUser: mocks.refresh
            })
    };
});
vi.mock('@/state/shellStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/state/shellStore')>()),
    useShellStore: () => false
}));
vi.mock('@/services/dialogService', () => ({ openWorldDialog: vi.fn() }));
vi.mock('@/services/toastService', () => ({ toast: { add: vi.fn() } }));
vi.mock('@/services/notificationMarkAllSeenService', () => ({
    markAllNotificationsSeenWithFeedback: mocks.markAll
}));
vi.mock('@/services/vrcNotificationService', () => ({
    refreshVrcNotificationsForCurrentUser: mocks.refresh,
    setVrcNotificationCenterOpen: vi.fn()
}));
vi.mock('@/services/vrccNotificationService', () => ({
    markVrccRecentRead: mocks.recent,
    syncVrccNotesIfDue: mocks.sync
}));
vi.mock('./useNotificationRuntime', () => ({
    useNotificationRuntime: () => ({ currentUserId: 'usr_me' })
}));
vi.mock('./useNotificationTypeLabel', () => ({
    useNotificationTypeLabel: () => vi.fn()
}));
vi.mock('./useNotificationActions', () => ({
    useNotificationActions: () => ({ pendingNotificationKeys: new Set() })
}));
vi.mock('@/components/dialogs/InviteMessageDialog', () => ({
    InviteMessageDialog: () => null
}));
vi.mock('@/features/notifications/components/NotificationViewParts', () => ({
    BoopReplyDialog: () => null
}));
vi.mock('@/features/notifications/drawer/NotificationDrawerList', () => ({
    NotificationDrawerList: () => null
}));
vi.mock('@/ui/shadcn/sheet', () => {
    const Wrapper = ({ children }: { children?: ReactNode }) => (
        <div>{children}</div>
    );
    return {
        Sheet: Wrapper,
        SheetContent: Wrapper,
        SheetHeader: Wrapper,
        SheetTitle: Wrapper,
        SheetClose: Wrapper
    };
});
vi.mock('@/ui/shadcn/tooltip', () => ({
    Tooltip: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    TooltipTrigger: ({ render: element }: { render: ReactNode }) => element,
    TooltipContent: () => null
}));

import { VrcNotificationCenterHost } from './VrcNotificationCenterHost';

const localLabel = 'side_panel.notification_center.mark_current_source_read';
const recentLabel = 'side_panel.notification_center.vrcc_remote_read';

beforeEach(() => {
    vi.clearAllMocks();
    mocks.source = 'vrcc';
    mocks.unseenCount = 1;
    mocks.vrccUnseenCount = 1;
    mocks.pendingInviteCount = 0;
    mocks.progress = null;
    mocks.sync.mockResolvedValue(undefined);
    mocks.markAll.mockResolvedValue(undefined);
    mocks.recent.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe('notification center source read actions', () => {
    it.each(['vrcc', 'vrchat'] as const)(
        'passes current %s source without marking recent remotely',
        (source) => {
            mocks.source = source;
            mocks.vrccUnseenCount = source === 'vrcc' ? 1 : 0;
            render(<VrcNotificationCenterHost />);
            fireEvent.click(screen.getByRole('button', { name: localLabel }));
            expect(mocks.markAll).toHaveBeenCalledWith(
                'host.vrc_notification_center.toast.failed_to_mark_notifications_as_seen',
                source
            );
            expect(mocks.recent).not.toHaveBeenCalled();
        }
    );

    it('disables VRChat local mark when only VRCC has unread work', () => {
        mocks.source = 'vrchat';
        render(<VrcNotificationCenterHost />);
        expect(
            (
                screen.getByRole('button', {
                    name: localLabel
                }) as HTMLButtonElement
            ).disabled
        ).toBe(true);
    });

    it('disables VRCC local mark when only VRChat invites remain', () => {
        mocks.unseenCount = 0;
        mocks.vrccUnseenCount = 0;
        mocks.pendingInviteCount = 1;
        render(<VrcNotificationCenterHost />);
        expect(
            (
                screen.getByRole('button', {
                    name: localLabel
                }) as HTMLButtonElement
            ).disabled
        ).toBe(true);
    });

    it('keeps the explicit recent remote action independent of local mark', () => {
        render(<VrcNotificationCenterHost />);
        fireEvent.click(screen.getByRole('button', { name: recentLabel }));
        expect(mocks.recent).toHaveBeenCalledTimes(1);
        expect(mocks.markAll).not.toHaveBeenCalled();
    });

    it('uses the current-source progress label and disables concurrent marking', () => {
        mocks.progress = { done: 0, total: 1 };
        render(<VrcNotificationCenterHost />);
        const label =
            'side_panel.notification_center.marking_current_source_read';
        expect(
            (screen.getByRole('button', { name: label }) as HTMLButtonElement)
                .disabled
        ).toBe(true);
        expect(screen.getByRole('progressbar', { name: label })).toBeTruthy();
    });
});
