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
    RouteIcon,
    CalendarDaysIcon,
    MessagesSquareIcon,
    HandshakeIcon,
    HeadsetIcon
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
        onMarkSeen: vi.fn(),
        onOpenGroupModeration: vi.fn(),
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
    it.each([
        ['link', LinkIcon],
        ['mutual', UsersRoundIcon],
        ['gift', GiftIcon],
        ['invite', TicketIcon],
        ['yq', MessageCircleIcon],
        ['map', GlobeIcon],
        ['about', BadgeCheckIcon],
        ['cross', RouteIcon],
        ['today', CalendarDaysIcon],
        ['chat', MessagesSquareIcon],
        ['xd', HandshakeIcon],
        ['support', HeadsetIcon]
    ])('uses an event icon, not a player avatar, for %s', (kind, Icon) => {
        const row = { source: 'vrcc', type: 'vrcc.notice', eventKind: kind };
        expect(getDiscIcon(row)).toBe(Icon);
        expect(usesAvatar(row)).toBe(false);
    });
    it('does not infer an event from generic message text', () => {
        expect(
            getDiscIcon({
                source: 'vrcc',
                type: 'vrcc.notice',
                message: '星轨相交'
            })
        ).toBe(BellIcon);
        expect(
            getDiscIcon({
                source: 'vrcc',
                type: 'vrcc.notice',
                eventKind: 'future'
            })
        ).toBe(BellIcon);
    });
});

describe('buildOrderedActions', () => {
    it.each([
        ['vrcc:map:wrld_test', 'vrcc.current_map.open'],
        ['vrcc:post:12', 'vrcc.crossings.open_page'],
        ['vrcc:notifications', 'vrcc.crossings.open_page']
    ])('offers only the supported source target for %s', (link, label) => {
        const actions = buildActions(
            { source: 'vrcc', type: 'vrcc.notice', link },
            createHandlers()
        );
        expect(actions.map(({ key, label: text }) => [key, text])).toEqual([
            ['open-vrcc-target', label]
        ]);
    });
    it('distinguishes external browser actions from internal crossings and maps', () => {
        const generic = buildActions(
            { source: 'vrcc', type: 'vrcc.notice', link: 'vrcc:notifications' },
            createHandlers()
        )[0];
        expect(generic.Icon).toBe(ExternalLinkIcon);
        expect(generic.label).toBe('vrcc.crossings.open_page');
        const crossing = buildActions(
            { source: 'vrcc', type: 'vrcc.notice', eventKind: 'cross' },
            createHandlers()
        )[0];
        expect(crossing.Icon).toBe(RouteIcon);
        expect(crossing.label).toBe('vrcc.tab.crossings');
        const map = buildActions(
            { source: 'vrcc', type: 'vrcc.notice', eventKind: 'map' },
            createHandlers()
        )[0];
        expect(map.Icon).toBe(GlobeIcon);
        expect(map.label).toBe('vrcc.tab.maps');
    });
    it('labels the friend request hide as ignore and keeps mark seen beside it', () => {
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
            'ignore',
            'mark-seen'
        ]);
        expect(actions[1]?.label).toBe('view.notification.actions.ignore');
        actions[1]?.onClick();
        expect(handlers.onHideNotification).toHaveBeenCalledWith(notification);
        actions[2]?.onClick();
        expect(handlers.onMarkSeen).toHaveBeenCalledWith(notification);
    });

    it('offers mark seen after the remote decline for an invite', () => {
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
            'mark-seen'
        ]);
        actions[2]?.onClick();
        expect(handlers.onMarkSeen).toHaveBeenCalledWith(notification);
        expect(handlers.onHideNotification).not.toHaveBeenCalled();
    });

    it('keeps the decline actions but drops mark seen once an invite is read', () => {
        const actions = buildActions(
            {
                id: 'notif_invite',
                type: 'invite',
                version: 1,
                seen: true,
                senderUserId: 'usr_sender'
            },
            createHandlers()
        );

        expect(actions.map((action) => action.key)).toEqual([
            'decline-with-message',
            'decline'
        ]);
    });

    it('offers mark seen next to the reply for an unseen boop', () => {
        const actions = buildActions(
            {
                id: 'notif_boop',
                type: 'boop',
                version: 2,
                seen: false,
                senderUserId: 'usr_sender',
                responses: []
            },
            createHandlers()
        );

        expect(actions.map((action) => action.key)).toEqual([
            'reply-boop',
            'mark-seen'
        ]);
    });

    it('marks every action as a VRChat operation', () => {
        const actions = buildActions(
            {
                id: 'notif_friend_request',
                type: 'friendRequest',
                version: 1,
                senderUserId: 'usr_sender',
                seen: false
            },
            createHandlers()
        );

        expect(actions.map((action) => action.scope)).toEqual([
            'vrchat',
            'vrchat',
            'vrchat'
        ]);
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

    it('opens group moderation for a join request of a known group', () => {
        const handlers = createHandlers();
        const actions = buildActions(
            {
                id: 'notif_join_request',
                type: 'group.joinRequest',
                senderUserId: 'usr_sender',
                data: { groupId: 'grp_1', groupName: 'Group' }
            },
            handlers
        );

        expect(actions.map((action) => action.key)).toEqual([
            'open-moderation'
        ]);
        expect(actions[0]?.scope).toBe('local');
        actions[0]?.onClick();
        expect(handlers.onOpenGroupModeration).toHaveBeenCalledWith('grp_1');
        expect(
            buildActions(
                {
                    id: 'notif_join_request',
                    type: 'group.joinRequest',
                    senderUserId: 'usr_sender'
                },
                createHandlers()
            )
        ).toEqual([]);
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
