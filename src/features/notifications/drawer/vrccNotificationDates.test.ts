import { describe, expect, it } from 'vitest';

import { sectionVrccNotifications } from './vrccNotificationDates';
const now = new Date(2026, 10, 30, 12).getTime();
describe('sectionVrccNotifications', () => {
    it('uses local calendar boundaries and preserves row order and facts', () => {
        const rows = [
            {
                id: 'a',
                createdAt: new Date(2026, 10, 30, 0).toISOString(),
                seen: false
            },
            {
                id: 'b',
                createdAt: new Date(2026, 10, 30, 1).getTime(),
                seen: true
            },
            {
                id: 'c',
                createdAt: new Date(2026, 10, 29, 23, 59).toISOString()
            },
            { id: 'd', created_at: new Date(2026, 9, 1).toISOString() }
        ];
        const before = structuredClone(rows);
        const sections = sectionVrccNotifications(rows, now);
        expect(sections.map((s) => s.label)).toEqual([
            'today',
            'yesterday',
            'date'
        ]);
        expect(sections.flatMap((s) => s.rows)).toEqual(rows);
        expect(sections[0]?.rows).toHaveLength(2);
        expect(rows).toEqual(before);
    });
    it('handles year rollover, epoch zero, invalid timestamps and empty results', () => {
        const january = new Date(2027, 0, 1, 12).getTime();
        expect(
            sectionVrccNotifications(
                [{ createdAt: new Date(2026, 11, 31).toISOString() }],
                january
            )[0]?.label
        ).toBe('yesterday');
        expect(
            sectionVrccNotifications([{ createdAt: 0 }], now)[0]?.timestamp
        ).toBe(0);
        expect(
            sectionVrccNotifications([{ createdAt: 'invalid' }, {}], now)[0]
                ?.rows
        ).toHaveLength(2);
        expect(sectionVrccNotifications([], now)).toEqual([]);
    });
});
