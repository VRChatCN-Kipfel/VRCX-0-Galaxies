// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from 'vitest';

import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';

import {
    isVrccNotification,
    isVrccNotificationLink,
    VRCC_NOTIFICATION_TYPE
} from './vrccNotification';

describe('vrccNotification', () => {
    it('uses generated literal values without mixing id and type prefixes', () => {
        const source = VRCC_NOTIFICATION_SOURCE;
        const noticeType: 'vrcc.notice' = source.noticeType;
        const noticeIdPrefix: 'vrcc_' = source.idPrefixes.notice;
        const noteIdPrefix: 'vrcc_n_' = source.idPrefixes.note;
        expect(noticeType).toBe(VRCC_NOTIFICATION_TYPE);
        expect(`${noticeIdPrefix}42`).not.toBe(`${noteIdPrefix}42`);
        expect(isVrccNotification({ type: 'vrcc.future.kind' })).toBe(true);
        expect(isVrccNotification({ type: noticeIdPrefix })).toBe(false);
        expect(Object.values(source.noteTypes)).toHaveLength(7);
        expect(new Set(Object.values(source.noteTypes)).size).toBe(7);
        for (const [kind, type] of Object.entries(source.noteTypes)) {
            expect(type).toBe(`${source.noteTypePrefix}${kind}`);
            expect(isVrccNotification({ type })).toBe(true);
        }
    });

    /** 固定 wire 值作为回归期望，不随生成值机械改写。 */
    it('keeps the type string the backend writes', () => {
        expect(VRCC_NOTIFICATION_TYPE).toBe('vrcc.notice');
    });

    it('recognises the link scheme the backend writes', () => {
        expect(isVrccNotificationLink('vrcc:notifications')).toBe(true);
        expect(isVrccNotificationLink('  vrcc:notifications  ')).toBe(true);

        // 外部地址不能被当成站内跳转，否则点了会什么都不发生。
        expect(isVrccNotificationLink('https://vrcc.cc/match/')).toBe(false);
        expect(
            isVrccNotificationLink(
                'user:usr_00000000-0000-0000-0000-000000000000'
            )
        ).toBe(false);
        expect(isVrccNotificationLink('')).toBe(false);
        expect(isVrccNotificationLink(null)).toBe(false);
    });

    it('recognises a row by its type', () => {
        expect(isVrccNotification({ type: 'vrcc.notice' })).toBe(true);
        // `me/notes` 细分出来的族：按前缀认，**新增一种 kind 时这里不用改**。
        expect(isVrccNotification({ type: 'vrcc.note.link' })).toBe(true);
        expect(isVrccNotification({ type: 'vrcc.note.map' })).toBe(true);
        expect(isVrccNotification({ type: ' vrcc.note.yq ' })).toBe(true);
        // 前缀必须以点收尾：`vrccX` 不是站外来源。
        expect(isVrccNotification({ type: 'vrccX' })).toBe(false);
        expect(isVrccNotification({ type: 'invite' })).toBe(false);
        expect(isVrccNotification(null)).toBe(false);
        expect(isVrccNotification(undefined)).toBe(false);
    });
});
