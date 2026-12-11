import { describe, expect, it } from 'vitest';

import { stackVrccNotifications } from './vrccNotificationStacks';

const row = (id: string, eventKind: string) => ({
    id,
    source: 'vrcc',
    type: 'vrcc.notice',
    eventKind
});
const withUrl = (id: string, eventKind: string, url: string) => ({
    ...row(id, eventKind),
    link: 'vrcc:notifications',
    details: { vrcc: { url } }
});

describe('星遇通知折叠', () => {
    it('折叠连续且实际落到 crossings 页的交汇', () => {
        const rows = [
            row('a', 'cross'),
            withUrl('b', 'cross', 'https://vrcc.cc/match/?tab=inbox'),
            row('map', 'map'),
            row('c', 'cross')
        ];
        expect(
            stackVrccNotifications(rows).map((stack) =>
                stack.rows.map(({ id }) => id)
            )
        ).toEqual([['a', 'b'], ['map'], ['c']]);
    });

    it('按种类和安全落点折叠，并分开无法区分对象的人际事件', () => {
        const post = 'https://vrcc.cc/match/?post=12';
        const rows = [
            withUrl('a', 'yq', post),
            withUrl('b', 'yq', post),
            withUrl('c', 'support', post),
            withUrl('d', 'yq', 'https://vrcc.cc/match/?post=13'),
            withUrl('e', 'yq', post),
            { ...row('f', 'map'), link: 'vrcc:map:wrld_a' },
            { ...row('g', 'map'), link: 'vrcc:map:wrld_b' },
            row('h', 'mutual'),
            row('i', 'mutual'),
            row('j', 'chat'),
            withUrl('k', 'chat', 'https://vrcc.cc/match/?tab=inbox'),
            row('l', ''),
            row('m', '')
        ];
        expect(
            stackVrccNotifications(rows).map((stack) =>
                stack.rows.map(({ id }) => id)
            )
        ).toEqual([
            ['a', 'b'],
            ['c'],
            ['d'],
            ['e'],
            ['f'],
            ['g'],
            ['h'],
            ['i'],
            ['j'],
            ['k'],
            ['l'],
            ['m']
        ]);
    });
});
