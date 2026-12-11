// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from 'vitest';

import { isVrccNotification, isVrccNotificationLink } from './vrccNotification';

describe('星遇通知来源', () => {
    it('只按通知的显式来源识别星遇', () => {
        expect(isVrccNotification({ source: 'vrcc' })).toBe(true);
        expect(isVrccNotification({ type: 'vrcc.notice' })).toBe(false);
        expect(isVrccNotification({ type: 'vrcc.note.map' })).toBe(false);
        expect(isVrccNotification({ source: 'vrchat', type: 'invite' })).toBe(
            false
        );
        expect(isVrccNotification(null)).toBe(false);
    });

    it('区分内部链接与外部链接', () => {
        expect(isVrccNotificationLink('  vrcc:notifications  ')).toBe(true);
        expect(isVrccNotificationLink('https://vrcc.cc/match/')).toBe(false);
        expect(isVrccNotificationLink(null)).toBe(false);
    });
});
