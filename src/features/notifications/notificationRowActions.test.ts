import type { TFunction } from 'i18next';
import {
    ExternalLinkIcon,
    ReplyIcon,
    LinkIcon,
    UsersRoundIcon,
    GiftIcon,
    TicketIcon,
    MessageCircleIcon,
    GlobeIcon,
    BadgeCheckIcon,
    BellIcon,
    RouteIcon
} from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';

import {
    buildOrderedActions,
    getDiscIcon,
    usesAvatar,
    type NotificationRowActionHandlers
} from './notificationRowActions';

const t = ((key: string) => key) as TFunction;

function createHandlers(): NotificationRowActionHandlers {
    return {
        onAcceptFriendRequest: vi.fn(),
        onAcceptRequestInvite: vi.fn(),
        onHideNotification: vi.fn(),
        onIgnoreNotificationLocally: vi.fn(),
        onMarkSeen: vi.fn(),
        onSendInviteResponseWithMessage: vi.fn(),
        onSendNotificationResponse: vi.fn()
    };
}

function buildActions(
    notification: NotificationRow,
    handlers: NotificationRowActionHandlers
) {
    return buildOrderedActions({
        notification,
        currentUserId: 'usr_self',
        canInviteFromCurrentLocation: false,
        handlers,
        t
    });
}

describe('vrcc event icons', () => {
    it('uses a route icon for the exact legacy crossing template', () => {
        expect(
            getDiscIcon({
                type: 'vrcc.notice',
                message: '刚刚有一颗星和你星轨相交。'
            })
        ).toBe(RouteIcon);
    });
    it.each([
        ['link', LinkIcon],
        ['mutual', UsersRoundIcon],
        ['gift', GiftIcon],
        ['invite', TicketIcon],
        ['yq', MessageCircleIcon],
        ['map', GlobeIcon],
        ['about', BadgeCheckIcon]
    ])('uses an event icon, not a player avatar, for %s', (kind, Icon) => {
        const row = { type: `vrcc.note.${kind}` };
        expect(getDiscIcon(row)).toBe(Icon);
        expect(usesAvatar(row)).toBe(false);
    });
    it('does not infer an event from generic message text', () => {
        expect(getDiscIcon({ type: 'vrcc.notice', message: '星轨相交' })).toBe(
            BellIcon
        );
        expect(getDiscIcon({ type: 'vrcc.note.future' })).toBe(BellIcon);
    });
});

describe('buildOrderedActions', () => {
    it.each([
        ['vrcc:map:wrld_test', 'vrcc.current_map.open'],
        ['vrcc:post:12', 'vrcc.crossings.open_page'],
        ['vrcc:notifications', 'vrcc.crossings.open_page']
    ])('offers only the supported source target for %s', (link, label) => {
        const actions = buildActions(
            { type: 'vrcc.notice', link },
            createHandlers()
        );
        expect(actions.map(({ key, label: text }) => [key, text])).toEqual([
            ['open-vrcc-target', label]
        ]);
    });
    it('distinguishes external browser actions from internal crossings and maps', () => {
        const generic = buildActions(
            { type: 'vrcc.notice', link: 'vrcc:notifications' },
            createHandlers()
        )[0];
        expect(generic.Icon).toBe(ExternalLinkIcon);
        expect(generic.label).toBe('vrcc.crossings.open_page');
        const crossing = buildActions(
            { type: 'vrcc.notice', message: '刚刚有一颗星和你星轨相交。' },
            createHandlers()
        )[0];
        expect(crossing.Icon).toBe(RouteIcon);
        expect(crossing.label).toBe('vrcc.tab.crossings');
        const map = buildActions(
            { type: 'vrcc.note.map' },
            createHandlers()
        )[0];
        expect(map.Icon).toBe(GlobeIcon);
        expect(map.label).toBe('vrcc.tab.maps');
    });
    it('adds mark seen as the third action for an unseen friend request', () => {
        const handlers = createHandlers();
        const notification: NotificationRow = {
            id: 'notif_friend_request',
            type: 'friendRequest',
            version: 1,
            senderUserId: 'usr_sender',
            seen: false
        };

        const actions = buildActions(notification, handlers);

        expect(actions.map((action) => action.key)).toEqual([
            'accept',
            'decline',
            'mark-seen'
        ]);
        actions[2]?.onClick();
        expect(handlers.onMarkSeen).toHaveBeenCalledWith(notification);
    });

    it('offers a local ignore after the remote decline for an invite', () => {
        const handlers = createHandlers();
        const notification: NotificationRow = {
            id: 'notif_invite',
            type: 'invite',
            version: 1,
            senderUserId: 'usr_sender'
        };

        const actions = buildActions(notification, handlers);

        expect(actions.map((action) => action.key)).toEqual([
            'decline-with-message',
            'decline',
            'ignore-locally'
        ]);
        actions[2]?.onClick();
        expect(handlers.onIgnoreNotificationLocally).toHaveBeenCalledWith(
            notification
        );
        expect(handlers.onHideNotification).not.toHaveBeenCalled();
    });

    it('adds a manual reply response for a received boop', () => {
        const handlers = createHandlers();
        const notification: NotificationRow = {
            id: 'notif_boop',
            type: 'boop',
            senderUserId: 'usr_sender',
            responses: []
        };

        const actions = buildActions(notification, handlers);

        expect(actions.map((action) => action.key)).toEqual(['reply-boop']);
        expect(actions[0]?.Icon).toBe(ReplyIcon);
        expect(actions[0]?.label).toBe('view.notification.action.send_boop');
        actions[0]?.onClick();
        expect(handlers.onSendNotificationResponse).toHaveBeenCalledWith(
            notification,
            {
                icon: 'reply',
                type: 'reply'
            }
        );
    });

    it('does not expose a boop action without a sender user id', () => {
        const actions = buildActions(
            {
                id: 'notif_boop',
                type: 'boop',
                responses: []
            },
            createHandlers()
        );

        expect(actions).toEqual([]);
    });

    it('keeps the manual reply available after a boop expires', () => {
        const actions = buildActions(
            {
                id: 'notif_boop',
                type: 'boop',
                senderUserId: 'usr_sender',
                expired: true,
                responses: []
            },
            createHandlers()
        );

        expect(actions.map((action) => action.key)).toEqual(['reply-boop']);
    });

    it('keeps actions hidden for other expired notifications', () => {
        const actions = buildActions(
            {
                id: 'notif_invite',
                type: 'invite',
                senderUserId: 'usr_sender',
                expired: true,
                responses: [{ type: 'accept', text: 'Accept' }]
            },
            createHandlers()
        );

        expect(actions).toEqual([]);
    });
});
