import { beforeEach, describe, expect, it } from 'vitest';

import {
    selectCanMarkAllSeenForSource,
    useVrcNotificationStore
} from './vrcNotificationStore';

// The former HEAD suite's IO/scope/mark-all regressions now live in
// vrcNotificationService.test.ts. Keep projection-only responsibilities here.
describe('vrcNotificationStore projection', () => {
    beforeEach(() => useVrcNotificationStore.getState().reset());

    it('keeps VRCC out of VRChat buckets while deriving the total and source counts', () => {
        useVrcNotificationStore.getState().setLoadedRows(
            [
                { id: 'chat', type: 'friendRequest', version: 1, seen: false },
                {
                    id: 'vrcc',
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    eventKind: 'future',
                    version: 2,
                    seen: false
                }
            ],
            null,
            500
        );
        const state = useVrcNotificationStore.getState();
        expect(state.unseenCount).toBe(2);
        expect(state.vrccUnseenCount).toBe(1);
        expect(state.categories.friend.unseen.map((row) => row.id)).toEqual([
            'chat'
        ]);
        expect(state.categories.other.unseen).toEqual([]);
    });

    it('counts recent dismissible work only in the VRChat source', () => {
        useVrcNotificationStore.getState().setLoadedRows(
            [
                {
                    id: 'chat',
                    type: 'group.announcement',
                    version: 2,
                    seen: true,
                    createdAt: new Date().toISOString(),
                    responses: [{ type: 'delete' }]
                },
                {
                    id: 'vrcc',
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    version: 2,
                    seen: true,
                    createdAt: new Date().toISOString(),
                    responses: [{ type: 'delete' }]
                }
            ],
            null,
            500
        );
        const state = useVrcNotificationStore.getState();
        expect(state.recentDismissibleCount).toBe(1);
        expect(selectCanMarkAllSeenForSource(state, 'vrchat')).toBe(true);
        expect(selectCanMarkAllSeenForSource(state, 'vrcc')).toBe(false);
    });

    it('keeps other-source failures when a scoped batch starts and finishes', () => {
        useVrcNotificationStore.setState({
            markAllSeenFailedIds: ['chat', 'vrcc']
        });
        const store = useVrcNotificationStore.getState();
        const attempted = new Set(['chat']);
        store.startMarkAllSeen(
            { total: 1, done: 0, activeId: '', queuedIds: [] },
            attempted
        );
        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            ['vrcc']
        );
        store.finishMarkAllSeen(['chat'], attempted);
        expect(useVrcNotificationStore.getState().markAllSeenFailedIds).toEqual(
            ['vrcc', 'chat']
        );
    });

    it.each(['seen', 'expired', 'deleted', 'effects', 'reset'] as const)(
        'prunes failed-action metadata on %s',
        (operation) => {
            const store = useVrcNotificationStore.getState();
            useVrcNotificationStore.setState({
                markAllSeenFailedIds: ['id'],
                markAllSeenFailureActions: { id: 'dismiss' }
            });
            if (operation === 'seen')
                store.markNotificationsSeen(new Set(['id']));
            if (operation === 'expired')
                store.expireNotifications(new Set(['id']));
            if (operation === 'deleted')
                store.removeNotification(new Set(['id']));
            if (operation === 'effects')
                store.applyReadEffects(new Map([['id', 'seen']]));
            if (operation === 'reset') store.reset();
            expect(
                useVrcNotificationStore.getState().markAllSeenFailedIds
            ).toEqual([]);
            expect(
                useVrcNotificationStore.getState().markAllSeenFailureActions
            ).toEqual({});
        }
    );

    it('patches only non-empty fields and preserves bounded row order', () => {
        const store = useVrcNotificationStore.getState();
        store.setLoadedRows(
            [{ id: 'chat', type: 'message', details: { worldId: 'wrld_1' } }],
            null,
            500
        );
        const rows = useVrcNotificationStore.getState().rows;
        store.patchNotification('chat', { worldName: '  ' });
        expect(useVrcNotificationStore.getState().rows).toBe(rows);
        store.patchNotification('chat', {
            worldName: 'World',
            displayLocation: 'World #1'
        });
        expect(useVrcNotificationStore.getState().rows[0].details).toEqual({
            worldId: 'wrld_1',
            worldName: 'World',
            displayLocation: 'World #1'
        });
    });
});
