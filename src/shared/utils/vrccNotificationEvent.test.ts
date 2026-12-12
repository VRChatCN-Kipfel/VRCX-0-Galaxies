import { describe, expect, it } from 'vitest';

import { resolveVrccNotificationEvent } from './vrccNotificationEvent';

describe('星遇事件种类', () => {
    it('只读星遇来源的 eventKind', () => {
        const row = {
            source: 'vrcc',
            type: 'vrcc.notice',
            message: '刚刚有一颗星和你星轨相交。',
            details: { vrcc: { kind: 'cross' } }
        };
        expect(resolveVrccNotificationEvent(row)).toBeNull();
        expect(resolveVrccNotificationEvent({ ...row, eventKind: 'map' })).toBe(
            'map'
        );
        expect(
            resolveVrccNotificationEvent({ ...row, eventKind: 'future' })
        ).toBeNull();
        expect(
            resolveVrccNotificationEvent({
                source: 'vrchat',
                type: 'invite',
                eventKind: 'map'
            })
        ).toBeNull();
    });
});
