import { describe, expect, it } from 'vitest';

import {
    getVrccNotificationQueryFilter,
    matchesVrccNotificationFilter,
    VRCC_NOTIFICATION_FILTERS,
    type VrccNotificationFilter
} from './vrccNotificationFilters';

describe('星遇通知筛选', () => {
    const categories = [
        ['link', 'relationships'],
        ['mutual', 'relationships'],
        ['gift', 'relationships'],
        ['invite', 'relationships'],
        ['cross', 'crossings'],
        ['today', 'daily'],
        ['map', 'maps'],
        ['yq', 'feed'],
        ['chat', 'chat'],
        ['xd', 'xd'],
        ['support', 'support'],
        ['about', 'other']
    ] as const satisfies readonly [string, VrccNotificationFilter][];

    it.each(categories)('按 eventKind 将 %s 归入 %s', (eventKind, category) => {
        const row = { source: 'vrcc', type: 'vrcc.notice', eventKind };
        expect(
            VRCC_NOTIFICATION_FILTERS.filter((filter) =>
                matchesVrccNotificationFilter(row, filter)
            )
        ).toEqual(['all', category]);
        expect(getVrccNotificationQueryFilter(category).vrccKinds).toContain(
            eventKind
        );
    });

    it('其他包含缺失和未知种类，并向后端传入对应条件', () => {
        for (const eventKind of ['', 'future']) {
            expect(
                matchesVrccNotificationFilter(
                    { source: 'vrcc', type: 'vrcc.notice', eventKind },
                    'other'
                )
            ).toBe(true);
        }
        expect(getVrccNotificationQueryFilter('other')).toEqual({
            vrccKinds: ['about'],
            vrccOther: true
        });
        expect(getVrccNotificationQueryFilter('all')).toEqual({});
        expect(
            matchesVrccNotificationFilter(
                { source: 'vrchat', type: 'invite' },
                'all'
            )
        ).toBe(false);
    });
});
