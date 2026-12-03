// SPDX-License-Identifier: MPL-2.0

// @vitest-environment jsdom

import type { TFunction } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { openExternalLink } from '@/services/entityMediaService';
import { openVrccNotificationCenter } from '@/services/vrccNotificationService';
import { NAV_NAVIGATE_REQUESTED_EVENT } from '@/shared/events/navLayoutEvents';
import { VRCC_NOTIFICATION_TYPE } from '@/shared/utils/vrccNotification';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import {
    canDeclineNotification,
    getSafeVrccNotificationUrl,
    openSender,
    shouldShowDeleteLog
} from './notificationCenterUtils';

vi.mock('@/services/entityMediaService', () => ({
    openExternalLink: vi.fn(),
    convertFileUrlToImageUrl: vi.fn()
}));

beforeEach(() => {
    vi.clearAllMocks();
    useVrcNotificationStore.setState({
        isCenterOpen: false,
        centerSource: 'vrchat'
    });
});

vi.mock('@/services/dialogService', () => ({
    openWorldDialog: vi.fn(),
    openUserDialog: vi.fn(),
    openGroupDialog: vi.fn(),
    openAvatarDialog: vi.fn()
}));
import { openWorldDialog, openUserDialog } from '@/services/dialogService';

const t = ((key: string) => key) as TFunction;

function vrccRow(): NotificationRow {
    return {
        id: 'vrcc_7',
        version: 2,
        type: VRCC_NOTIFICATION_TYPE,
        link: 'vrcc:notifications',
        linkText: '',
        title: '星遇同频',
        message: '有人想和你连上',
        senderUserId: '',
        senderUsername: '星遇同频',
        seen: false,
        expired: false
    };
}

function captureNavigateRequests() {
    const targets: string[] = [];
    const listener = (event: Event) => {
        targets.push(String((event as CustomEvent<unknown>).detail));
    };
    window.addEventListener(NAV_NAVIGATE_REQUESTED_EVENT, listener);
    return {
        targets,
        stop: () =>
            window.removeEventListener(NAV_NAVIGATE_REQUESTED_EVENT, listener)
    };
}

describe('openSender', () => {
    it('opens the crossings tab for a resolved crossing and closes the drawer', () => {
        const navigate = captureNavigateRequests();
        useVrcNotificationStore.setState({ isCenterOpen: true });
        try {
            openSender(
                { ...vrccRow(), message: '刚刚有一颗星和你星轨相交。' },
                t
            );
            expect(navigate.targets).toEqual(['/vrcc?tab=crossings']);
            expect(useVrcNotificationStore.getState().isCenterOpen).toBe(false);
        } finally {
            navigate.stop();
        }
    });
    it('opens a structured source world without treating a legacy sender as a player', () => {
        openSender(
            {
                ...vrccRow(),
                link: 'vrcc:map:wrld_test',
                senderUserId: 'usr_wrong'
            },
            t
        );
        expect(openWorldDialog).toHaveBeenCalledWith({ worldId: 'wrld_test' });
        expect(openUserDialog).not.toHaveBeenCalled();
    });
    it('opens the website fallback rather than reopening the current drawer or old page', () => {
        const navigate = captureNavigateRequests();
        useVrcNotificationStore.setState({ isCenterOpen: true });
        try {
            openSender(vrccRow(), t);

            expect(navigate.targets).toEqual([]);
            expect(openExternalLink).toHaveBeenCalledWith(
                'https://vrcc.cc/match',
                { directAccess: true }
            );
            expect(useVrcNotificationStore.getState().isCenterOpen).toBe(true);
        } finally {
            navigate.stop();
        }
    });
});

describe('VRCC source entry', () => {
    it('opens notifications in the controlled VRCC source without navigating', () => {
        const navigate = captureNavigateRequests();
        const refresh = vi
            .spyOn(useVrcNotificationStore.getState(), 'refreshForCurrentUser')
            .mockResolvedValue([]);
        try {
            openVrccNotificationCenter();
            expect(useVrcNotificationStore.getState()).toMatchObject({
                isCenterOpen: true,
                centerSource: 'vrcc'
            });
            useVrcNotificationStore.getState().openCenter();
            expect(useVrcNotificationStore.getState().centerSource).toBe(
                'vrcc'
            );
            expect(navigate.targets).toEqual([]);
        } finally {
            refresh.mockRestore();
            navigate.stop();
        }
    });
    it.each(['crossings', 'maps', 'mutuals', 'me'] as const)(
        'still closes the drawer for %s',
        (tab) => {
            const navigate = captureNavigateRequests();
            useVrcNotificationStore.setState({ isCenterOpen: true });
            try {
                openVrccNotificationCenter(tab);
                expect(navigate.targets).toEqual([`/vrcc?tab=${tab}`]);
                expect(useVrcNotificationStore.getState().isCenterOpen).toBe(
                    false
                );
            } finally {
                navigate.stop();
            }
        }
    );
});

describe('safe VRCC notification targets', () => {
    // 旧 toAbsolute 的 URL 用例迁到实际消费者；不再替不可信路径拼接域名。
    it.each([
        'https://vrcc.cc/post/12?q=a#reply',
        'https://VRCC.CC:443/match',
        'https://vrcc.cc/match/?tab=inbox'
    ])('opens a safe source URL: %s', (url) => {
        expect(getSafeVrccNotificationUrl(url)).toBe(new URL(url).href);
        openSender({ ...vrccRow(), details: { vrcc: { url } } }, t);
        expect(openExternalLink).toHaveBeenCalledWith(new URL(url).href, {
            directAccess: true
        });
        expect(openUserDialog).not.toHaveBeenCalled();
    });
    it.each([
        'http://vrcc.cc/match',
        'http://vrcc.cc/match/',
        'https://evil.example/match/',
        'https://vrcc.cc.evil.example/',
        '/match/?tab=inbox',
        'match/?tab=inbox',
        'javascript:alert(1)',
        'https://vrcc.cc.evil.test/',
        'https://evil.test/vrcc.cc',
        'https://sub.vrcc.cc/',
        'https://user:pass@vrcc.cc/',
        'https://user@vrcc.cc/',
        'https://vrcc.cc:8443/',
        '//vrcc.cc/match',
        'not a url',
        '',
        'https://vrcc.cc./'
    ])('rejects unsafe source URL and falls back: %s', (url) => {
        expect(getSafeVrccNotificationUrl(url)).toBeNull();
        openSender({ ...vrccRow(), details: { vrcc: { url } } }, t);
        expect(openExternalLink).toHaveBeenCalledWith('https://vrcc.cc/match', {
            directAccess: true
        });
    });
    it('keeps resolved map navigation internal even when an external URL is available', () => {
        const navigate = captureNavigateRequests();
        useVrcNotificationStore.setState({ isCenterOpen: true });
        try {
            openSender(
                {
                    ...vrccRow(),
                    type: 'vrcc.note.map',
                    details: { vrcc: { url: 'https://vrcc.cc/map' } }
                },
                t
            );
            expect(navigate.targets).toEqual(['/vrcc?tab=maps']);
            expect(useVrcNotificationStore.getState().isCenterOpen).toBe(false);
            expect(openExternalLink).not.toHaveBeenCalled();
        } finally {
            navigate.stop();
        }
    });
});

describe('canDeclineNotification', () => {
    /**
     * 「拒绝」走的是 VRChat 的隐藏接口。站外提醒的 id 在那边不存在，
     * 给这一行挂上按钮等于提供一个点了必然失败的入口。
     */
    it('is not offered for an out-of-app notice', () => {
        expect(canDeclineNotification(vrccRow())).toBe(false);
    });

    it('is still offered for an ordinary notice', () => {
        expect(
            canDeclineNotification({
                id: 'notif_1',
                type: 'invite',
                link: 'user:usr_1'
            })
        ).toBe(true);
    });
});

describe('shouldShowDeleteLog', () => {
    it.each(['friendRequest', 'ignoredFriendRequest'])(
        'allows deleting a %s only after it expired',
        (type) => {
            expect(shouldShowDeleteLog({ id: 'not_1', type })).toBe(false);
            expect(
                shouldShowDeleteLog({ id: 'not_1', type, expired: false })
            ).toBe(false);
            expect(
                shouldShowDeleteLog({ id: 'not_1', type, expired: true })
            ).toBe(true);
        }
    );

    it('allows deleting other notification types', () => {
        expect(shouldShowDeleteLog({ id: 'not_1', type: 'invite' })).toBe(true);
    });
});
