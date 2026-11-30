import { describe, expect, it } from 'vitest';

import { resolveVrccNotificationEvent } from './vrccNotificationEvent';
const message = '刚刚有一颗星和你星轨相交。';
describe('vrccNotificationEvent', () => {
    it('recognizes only the confirmed complete legacy template without mutating the row', () => {
        const row = { type: 'vrcc.notice', message };
        expect(resolveVrccNotificationEvent(row)).toEqual({
            kind: 'cross',
            source: 'legacy-text'
        });
        expect(row).toEqual({ type: 'vrcc.notice', message });
    });
    it.each([
        '星轨相交',
        '刚刚有一颗星和你星轨相交',
        '没有星轨相交。',
        `引用：${message}`,
        `${message}另一句话`
    ])('does not broadly match %s', (text) => {
        expect(
            resolveVrccNotificationEvent({ type: 'vrcc.notice', message: text })
                .kind
        ).toBeNull();
    });
    it('keeps explicit known or future kinds authoritative over legacy text', () => {
        expect(
            resolveVrccNotificationEvent({ type: 'vrcc.note.map', message })
                .kind
        ).toBe('map');
        expect(
            resolveVrccNotificationEvent({
                type: 'vrcc.notice',
                message,
                details: { vrcc: { kind: 'future' } }
            })
        ).toEqual({ kind: null, source: 'structured' });
        expect(
            resolveVrccNotificationEvent({ type: 'vrcc.note.future', message })
                .kind
        ).toBeNull();
        expect(
            resolveVrccNotificationEvent({ type: 'invite', message }).kind
        ).toBeNull();
    });
});
