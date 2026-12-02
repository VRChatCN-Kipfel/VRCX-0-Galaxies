import { describe, expect, it } from 'vitest';

import { VRCC_NOTIFICATION_SOURCE as SHARED_SOURCE } from '@/shared/constants/vrccNotificationSource';

import { VRCC_NOTIFICATION_SOURCE as NATIVE_SOURCE } from './bindings';

describe('generated notification source artifacts', () => {
    it('keeps shared literal values identical to the native Specta constant', () => {
        expect(SHARED_SOURCE).toEqual(NATIVE_SOURCE);
        const source: typeof NATIVE_SOURCE = SHARED_SOURCE;
        expect(source.noticeType).toBe('vrcc.notice');
    });
});
