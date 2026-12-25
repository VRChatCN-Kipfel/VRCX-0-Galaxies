// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NotificationRow as NotificationRecord } from '@/repositories/notificationPersistenceRepository';

import { openSender } from '../notificationCenterUtils';
import {
    NotificationRow,
    type NotificationFeedHandlers
} from './NotificationRow';

vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));
vi.mock('../notificationCenterUtils', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('../notificationCenterUtils')>();
    return { ...actual, openSender: vi.fn() };
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

function renderRow(notification: NotificationRecord) {
    const handlers: NotificationFeedHandlers = {
        onAcceptFriendRequest: vi.fn(),
        onAcceptRequestInvite: vi.fn(),
        onDeleteNotification: vi.fn(),
        onHideNotification: vi.fn(),
        onMarkSeen: vi.fn(),
        onOpenGroupModeration: vi.fn(),
        onSendInviteResponseWithMessage: vi.fn(),
        onSendNotificationResponse: vi.fn(),
        onOpenImagePreview: vi.fn(),
        onOpenLink: vi.fn()
    };
    render(
        <NotificationRow
            notification={notification}
            currentUserId="usr_me"
            canInviteFromCurrentLocation={false}
            handlers={handlers}
        />
    );
    return handlers;
}

describe('NotificationRow source link', () => {
    it.each([
        [
            {
                source: 'vrcc',
                type: 'vrcc.notice',
                link: 'vrcc:notifications',
                details: { vrcc: { url: 'https://vrcc.cc/post/12' } }
            },
            'vrcc.crossings.open_page',
            'lucide-external-link'
        ],
        [
            {
                source: 'vrcc',
                type: 'vrcc.notice',
                link: 'vrcc:notifications',
                eventKind: 'cross'
            },
            'vrcc.tab.crossings',
            'lucide-route'
        ],
        [
            {
                source: 'vrcc',
                type: 'vrcc.notice',
                eventKind: 'map',
                link: 'vrcc:map:wrld_test'
            },
            'vrcc.current_map.open',
            'lucide-globe'
        ],
        [
            { source: 'vrcc', type: 'vrcc.notice', eventKind: 'map' },
            'vrcc.tab.maps',
            'lucide-globe'
        ]
    ] as const)(
        'preserves the full source row and uses target label/icon for %s',
        (input, label, icon) => {
            const notification = { id: 'vrcc_test', ...input };
            const handlers = renderRow(notification);
            const linkButton = screen
                .getAllByRole('button', { name: label })
                .find((button) => button.className.includes('max-w-56'));
            expect(linkButton).toBeTruthy();
            expect(linkButton?.querySelector(`svg.${icon}`)).toBeTruthy();
            fireEvent.click(linkButton!);
            expect(openSender).toHaveBeenCalledWith(
                notification,
                expect.any(Function)
            );
            expect(handlers.onOpenLink).not.toHaveBeenCalled();
        }
    );

    it('keeps ordinary notification links on the existing link handler', () => {
        const handlers = renderRow({
            id: 'not_test',
            type: 'message',
            link: 'https://example.test/news',
            linkText: 'Read news'
        });
        fireEvent.click(screen.getByRole('button', { name: 'Read news' }));
        expect(handlers.onOpenLink).toHaveBeenCalledWith(
            'https://example.test/news'
        );
        expect(openSender).not.toHaveBeenCalled();
    });
});
