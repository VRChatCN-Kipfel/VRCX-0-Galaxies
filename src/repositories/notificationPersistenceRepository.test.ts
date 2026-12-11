import { beforeEach, describe, expect, it, vi } from 'vitest';

const commandMocks = vi.hoisted(() => ({
    appNotificationListQuery: vi.fn(),
    appNotificationPendingQuery: vi.fn(),
    appNotificationDiagnosticsQuery: vi.fn()
}));

const configMocks = vi.hoisted(() => ({
    getInt: vi.fn()
}));

vi.mock('@/platform/tauri/bindings', () => ({ commands: commandMocks }));
vi.mock('./configRepository', () => ({ default: configMocks }));

import {
    queryNotificationDiagnostics,
    queryNotifications,
    queryPendingNotifications,
    queryVrchatNotifications,
    queryVrccNotifications
} from './notificationPersistenceRepository';
import notificationPersistenceRepository from './notificationPersistenceRepository';

describe('notificationPersistenceRepository', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        configMocks.getInt.mockImplementation(
            async (key: string, fallback: number) =>
                key === 'maxTableSize_v2' ? 250 : fallback
        );
        commandMocks.appNotificationListQuery.mockResolvedValue([]);
    });

    it('queries account diagnostics without search, filters or paging parameters', async () => {
        const counts = {
            nullCount: 2,
            nonintegerCount: 1,
            outofrangeCount: 0,
            totalCount: 3
        };
        const output = {
            bySource: { vrchat: counts, vrcc: counts },
            queriedAt: '2026-01-01T00:00:00.000Z'
        };
        commandMocks.appNotificationDiagnosticsQuery.mockResolvedValue(output);
        await expect(queryNotificationDiagnostics(' usr_1 ')).resolves.toEqual(
            output
        );
        expect(
            commandMocks.appNotificationDiagnosticsQuery
        ).toHaveBeenCalledWith({ userId: 'usr_1' });
        expect(configMocks.getInt).not.toHaveBeenCalled();
        expect(commandMocks.appNotificationListQuery).not.toHaveBeenCalled();
    });

    it('uses the bounded default list query and normalizes nested row data', async () => {
        commandMocks.appNotificationListQuery.mockResolvedValueOnce([
            {
                id: 'notification_1',
                source: 'vrcc',
                type: 'vrcc.notice',
                eventKind: 'today',
                details: null,
                data: 'invalid',
                responses: [{ type: 'accept' }, null, 'invalid']
            }
        ]);

        await expect(
            notificationPersistenceRepository.queryNotifications({
                userId: ' usr_1 '
            })
        ).resolves.toEqual([
            {
                id: 'notification_1',
                source: 'vrcc',
                type: 'vrcc.notice',
                eventKind: 'today',
                details: {},
                data: {},
                responses: [{ type: 'accept' }]
            }
        ]);
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: '',
            source: '',
            filters: [],
            perTableLimit: 500,
            limit: 250,
            includeUnseen: true,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    it('uses the search limit and disables unseen expansion for filtered queries', async () => {
        configMocks.getInt.mockImplementation(async (key: string) =>
            key === 'searchLimit' ? 1200 : 250
        );

        await notificationPersistenceRepository.queryNotifications({
            userId: 'usr_1',
            search: ' sender ',
            filters: [' invite ', '']
        });

        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: 'sender',
            source: '',
            filters: ['invite'],
            perTableLimit: 1200,
            limit: 1200,
            includeUnseen: false,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    /** 翻页时把游标原样带过去，并且**不**展开未读（那条 SQL 没有 LIMIT）。 */
    it('passes the paging cursor and stops expanding unseen rows', async () => {
        await queryNotifications({
            userId: 'usr_1',
            before: { createdAt: '2026-04-04T00:00:00.000Z', id: 'n3' },
            limit: 50
        });

        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: '',
            source: '',
            filters: [],
            perTableLimit: 100,
            limit: 50,
            includeUnseen: false,
            beforeCreatedAt: '2026-04-04T00:00:00.000Z',
            beforeId: 'n3',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    it('bounds the initial unfiltered VRCC history without expanding unread rows', async () => {
        await queryVrccNotifications({
            userId: ' usr_1 '
        });
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: '',
            source: 'vrcc',
            filters: [],
            perTableLimit: 100,
            limit: 50,
            includeUnseen: false,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    it('passes source-limited newer cursors without expanding unseen rows', async () => {
        const after = { createdAt: '2026-04-04T00:00:00.000Z', id: 'vrcc_099' };
        await queryVrccNotifications({
            userId: ' usr_2 ',
            after,
            limit: 50,
            vrccKinds: ['about'],
            vrccOther: true
        });
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_2',
            search: '',
            source: 'vrcc',
            filters: [],
            vrccKinds: ['about'],
            vrccOther: true,
            limit: 50,
            perTableLimit: 100,
            includeUnseen: false,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: after.createdAt,
            afterId: after.id
        });
        await queryNotifications({ userId: 'usr_2', after, limit: 50 });
        expect(commandMocks.appNotificationListQuery).toHaveBeenLastCalledWith({
            userId: 'usr_2',
            search: '',
            source: '',
            filters: [],
            perTableLimit: 100,
            limit: 50,
            includeUnseen: false,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: after.createdAt,
            afterId: after.id
        });
    });

    it('queries complete VRChat history with a source predicate and no type enumeration', async () => {
        await queryVrchatNotifications({
            userId: ' usr_1 ',
            before: { createdAt: '2026-04-04T00:00:00Z', id: 'unknown' },
            limit: 20
        });
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: '',
            source: 'vrchat',
            filters: [],
            perTableLimit: 40,
            limit: 20,
            includeUnseen: false,
            beforeCreatedAt: '2026-04-04T00:00:00Z',
            beforeId: 'unknown',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    it('passes optional source independently of type filters and search', async () => {
        await queryNotifications({
            userId: 'usr_1',
            source: 'vrchat',
            search: ' future ',
            filters: [' future.kind '],
            vrccKinds: ['today'],
            vrccOther: true,
            limit: 10
        });
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: 'future',
            source: 'vrchat',
            filters: ['future.kind'],
            perTableLimit: 10,
            limit: 10,
            includeUnseen: false,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    it('rejects ambiguous paging directions before calling IPC', async () => {
        const cursor = { createdAt: '2026-01-01T00:00:00Z', id: 'n1' };
        await expect(
            queryVrccNotifications({
                userId: 'usr_1',
                before: cursor,
                after: cursor,
                limit: 50
            })
        ).rejects.toThrow('mutually exclusive');
        expect(commandMocks.appNotificationListQuery).not.toHaveBeenCalled();
    });

    it('queries bounded pending pages with independent full count and normalized rows', async () => {
        commandMocks.appNotificationPendingQuery.mockResolvedValue({
            rows: [
                {
                    id: 'old',
                    details: null,
                    data: null,
                    responses: [null, { type: 'accept' }]
                }
            ],
            totalCount: 503,
            hasMore: true,
            nextCursor: { createdAt: '2020-01-01T00:00:00Z', id: 'old' },
            queriedAt: 'now'
        });
        const before = { createdAt: '2020-01-02T00:00:00Z', id: 'newer' };
        const page = await queryPendingNotifications({
            userId: ' usr_1 ',
            before,
            limit: 50
        });
        expect(page.totalCount).toBe(503);
        expect(page.rows[0]).toMatchObject({
            details: {},
            data: {},
            responses: [{ type: 'accept' }]
        });
        expect(commandMocks.appNotificationPendingQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            limit: 50,
            beforeCreatedAt: before.createdAt,
            beforeId: before.id,
            afterCreatedAt: '',
            afterId: ''
        });
        expect(configMocks.getInt).not.toHaveBeenCalled();
        expect(commandMocks.appNotificationListQuery).not.toHaveBeenCalled();
        await queryPendingNotifications({ userId: 'usr_1', after: before });
        expect(
            commandMocks.appNotificationPendingQuery
        ).toHaveBeenLastCalledWith({
            userId: 'usr_1',
            limit: 50,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: before.createdAt,
            afterId: before.id
        });
    });
    it('rejects invalid pending limits/cursors and skips missing owner IPC', async () => {
        for (const limit of [0, 201, 1.5, Infinity])
            await expect(
                queryPendingNotifications({ userId: 'usr_1', limit })
            ).rejects.toThrow('limit');
        await expect(
            queryPendingNotifications({
                userId: 'usr_1',
                before: { createdAt: '', id: 'id' }
            })
        ).rejects.toThrow('cursor');
        const cursor = { createdAt: '2020-01-01T00:00:00Z', id: 'id' };
        await expect(
            queryPendingNotifications({
                userId: 'usr_1',
                before: cursor,
                after: cursor
            })
        ).rejects.toThrow('mutually exclusive');
        expect(await queryPendingNotifications({ userId: ' ' })).toMatchObject({
            rows: [],
            totalCount: 0,
            hasMore: false
        });
        expect(commandMocks.appNotificationPendingQuery).not.toHaveBeenCalled();
    });

    it('skips list IPC when no current user id is available', async () => {
        await expect(
            notificationPersistenceRepository.queryNotifications({
                userId: ' '
            })
        ).resolves.toEqual([]);
        expect(configMocks.getInt).not.toHaveBeenCalled();
        expect(commandMocks.appNotificationListQuery).not.toHaveBeenCalled();
    });
});
