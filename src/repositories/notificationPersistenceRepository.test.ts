import { beforeEach, describe, expect, it, vi } from 'vitest';

const commandMocks = vi.hoisted(() => ({
    appNotificationListQuery: vi.fn()
}));

const configMocks = vi.hoisted(() => ({
    getInt: vi.fn()
}));

vi.mock('@/platform/tauri/bindings', () => ({ commands: commandMocks }));
vi.mock('./configRepository', () => ({ default: configMocks }));

import {
    queryNotifications,
    queryVrchatNotifications,
    queryVrccNotifications
} from './notificationPersistenceRepository';

describe('notificationPersistenceRepository', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        configMocks.getInt.mockImplementation(
            async (key: string, fallback: number) =>
                key === 'maxTableSize_v2' ? 250 : fallback
        );
        commandMocks.appNotificationListQuery.mockResolvedValue([]);
    });

    it('uses the bounded default list query and normalizes nested row data', async () => {
        commandMocks.appNotificationListQuery.mockResolvedValueOnce([
            {
                id: 'notification_1',
                details: null,
                data: 'invalid',
                responses: [{ type: 'accept' }, null, 'invalid']
            }
        ]);

        await expect(
            queryNotifications({ userId: ' usr_1 ' })
        ).resolves.toEqual([
            {
                id: 'notification_1',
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

        await queryNotifications({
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

    it('searches persisted source history rather than the loaded drawer rows', async () => {
        await queryVrccNotifications({
            userId: ' usr_1 ',
            search: ' Skywell '
        });
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_1',
            search: 'Skywell',
            source: 'vrcc',
            filters: [],
            perTableLimit: 50000,
            limit: 50000,
            includeUnseen: false,
            beforeCreatedAt: '',
            beforeId: '',
            afterCreatedAt: '',
            afterId: ''
        });
    });

    it('passes source-limited newer cursors without expanding unseen rows', async () => {
        const after = { createdAt: '2026-04-04T00:00:00.000Z', id: 'vrcc_099' };
        await queryVrccNotifications({ userId: ' usr_2 ', after, limit: 50 });
        expect(commandMocks.appNotificationListQuery).toHaveBeenCalledWith({
            userId: 'usr_2',
            search: '',
            source: 'vrcc',
            filters: [],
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

    it('skips list IPC when no current user id is available', async () => {
        await expect(queryNotifications({ userId: ' ' })).resolves.toEqual([]);
        expect(configMocks.getInt).not.toHaveBeenCalled();
        expect(commandMocks.appNotificationListQuery).not.toHaveBeenCalled();
    });
});
