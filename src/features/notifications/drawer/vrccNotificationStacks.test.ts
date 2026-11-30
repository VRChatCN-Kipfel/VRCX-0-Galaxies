import { describe, expect, it } from 'vitest';

import { stackVrccNotifications } from './vrccNotificationStacks';
const cross = (id: string) => ({
    id,
    type: 'vrcc.notice',
    message: '刚刚有一颗星和你星轨相交。'
});
describe('stackVrccNotifications', () => {
    it('folds consecutive resolved events without mutating rows', () => {
        const rows = [
            cross('a'),
            { ...cross('b'), seen: true },
            { id: 'map', type: 'vrcc.note.map' },
            cross('c')
        ];
        const snapshot = structuredClone(rows);
        expect(
            stackVrccNotifications(rows).map((stack) =>
                stack.rows.map((row) => row.id)
            )
        ).toEqual([['a', 'b'], ['map'], ['c']]);
        expect(rows).toEqual(snapshot);
    });
    it('keeps unknown events and different target objects separate', () => {
        const rows = [
            { id: 'a', type: 'vrcc.notice' },
            { id: 'b', type: 'vrcc.notice' },
            { id: 'c', type: 'vrcc.note.map', link: 'vrcc:map:wrld_a' },
            { id: 'd', type: 'vrcc.note.map', link: 'vrcc:map:wrld_b' },
            { id: 'e', type: 'vrcc.note.about' },
            { id: 'f', type: 'vrcc.note.about' }
        ];
        expect(stackVrccNotifications(rows)).toHaveLength(6);
        expect(stackVrccNotifications([])).toEqual([]);
    });
});
