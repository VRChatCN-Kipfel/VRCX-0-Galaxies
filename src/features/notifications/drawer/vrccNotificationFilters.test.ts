import { describe, expect, it } from 'vitest';

import {
    getVrccNotificationFilter,
    matchesVrccNotificationFilter,
    VRCC_NOTIFICATION_FILTERS
} from './vrccNotificationFilters';

describe('vrccNotificationFilters', () => {
    it.each([
        ['link', 'relationships'],
        ['mutual', 'relationships'],
        ['gift', 'relationships'],
        ['invite', 'relationships'],
        ['map', 'maps'],
        ['yq', 'feed'],
        ['about', 'other']
    ])('classifies the persisted %s type as %s', (kind, category) => {
        expect(getVrccNotificationFilter({ type: `vrcc.note.${kind}` })).toBe(
            category
        );
    });

    it('keeps generic and future types in other without guessing from text', () => {
        expect(getVrccNotificationFilter({ type: 'vrcc.notice' })).toBe(
            'other'
        );
        expect(getVrccNotificationFilter({ type: 'vrcc.note.cross' })).toBe(
            'other'
        );
        expect(getVrccNotificationFilter({ type: ' vrcc.note.map ' })).toBe(
            'maps'
        );
    });

    it.each([null, undefined, {}, { type: 'invite' }, { type: 'vrccX' }])(
        'excludes non-source rows from every filter: %j',
        (row) => {
            for (const filter of VRCC_NOTIFICATION_FILTERS) {
                expect(matchesVrccNotificationFilter(row, filter)).toBe(false);
            }
        }
    );

    it('filters confirmed legacy crossings separately from other source notices', () => {
        expect(
            matchesVrccNotificationFilter(
                { type: 'vrcc.notice', message: '刚刚有一颗星和你星轨相交。' },
                'crossings'
            )
        ).toBe(true);
        expect(
            matchesVrccNotificationFilter(
                { type: 'vrcc.notice', message: '新的提醒' },
                'crossings'
            )
        ).toBe(false);
    });
    it('all includes every source type while a specific filter excludes others', () => {
        const row = { type: 'vrcc.note.map' };
        expect(matchesVrccNotificationFilter(row, 'all')).toBe(true);
        expect(matchesVrccNotificationFilter(row, 'maps')).toBe(true);
        expect(matchesVrccNotificationFilter(row, 'relationships')).toBe(false);
        expect(
            matchesVrccNotificationFilter({ type: 'vrcc.notice' }, 'all')
        ).toBe(true);
    });
});
