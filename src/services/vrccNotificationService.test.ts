import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
    sync: vi.fn(),
    unread: vi.fn(),
    recent: vi.fn(),
    load: vi.fn(),
    owner: 'usr_a',
    generation: 0
}));
vi.mock('@/platform/tauri/bindings', () => ({
    commands: {
        appVrccNotesSync: mocks.sync,
        appVrccUnread: mocks.unread,
        appVrccRecentNotifications: mocks.recent
    }
}));
vi.mock('@/state/runtimeStore', () => ({
    useRuntimeStore: {
        getState: () => ({ auth: { currentUserId: mocks.owner } })
    }
}));
vi.mock('@/services/vrcNotificationService', () => ({
    captureNotificationScope: () => ({
        currentUserId: mocks.owner,
        currentUserEndpoint: '',
        generation: mocks.generation
    }),
    isCurrentNotificationScope: (scope: {
        currentUserId: string;
        generation: number;
    }) =>
        scope.currentUserId === mocks.owner &&
        scope.generation === mocks.generation,
    loadVrcNotificationsForCurrentUser: mocks.load,
    openVrcNotificationCenter: vi.fn(),
    setVrcNotificationCenterOpen: vi.fn()
}));
vi.mock('@/shared/utils/vrccNavigation', () => ({ openVrccTab: vi.fn() }));
afterEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    mocks.owner = 'usr_a';
    mocks.generation = 0;
});
it('deduplicates sync and keeps reading separate from remote mark', async () => {
    let done!: () => void;
    mocks.sync.mockImplementation(
        () =>
            new Promise<void>((resolve) => {
                done = resolve;
            })
    );
    const { syncVrccNotesIfDue } = await import('./vrccNotificationService');
    const a = syncVrccNotesIfDue(true);
    const b = syncVrccNotesIfDue(true);
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    done();
    await Promise.all([a, b]);
    expect(mocks.recent).not.toHaveBeenCalled();
    expect(mocks.unread).toHaveBeenCalledWith(true);
    expect(mocks.load).toHaveBeenCalledTimes(1);
});
it('only explicit remote read marks recent and propagates failure', async () => {
    const { markVrccRecentRead } = await import('./vrccNotificationService');
    mocks.recent.mockRejectedValueOnce(new Error('scope'));
    await expect(markVrccRecentRead()).rejects.toThrow('scope');
    expect(mocks.recent).toHaveBeenCalledWith(true);
    expect(mocks.load).not.toHaveBeenCalled();
});
it('does not reload another owner after a delayed sync', async () => {
    let done!: () => void;
    mocks.sync.mockImplementation(
        () =>
            new Promise<void>((resolve) => {
                done = resolve;
            })
    );
    const { syncVrccNotesIfDue } = await import('./vrccNotificationService');
    const pending = syncVrccNotesIfDue(true);
    mocks.owner = 'usr_b';
    done();
    await pending;
    expect(mocks.load).not.toHaveBeenCalled();
});

it.each(['sync', 'recent'] as const)(
    'rejects the old %s scope after a same-owner generation reset',
    async (operation) => {
        let done!: () => void;
        const command = operation === 'sync' ? mocks.sync : mocks.recent;
        command.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    done = resolve;
                })
        );
        const service = await import('./vrccNotificationService');
        const pending =
            operation === 'sync'
                ? service.syncVrccNotesIfDue(true)
                : service.markVrccRecentRead();
        ++mocks.generation;
        done();
        await pending;
        expect(mocks.unread).not.toHaveBeenCalled();
        expect(mocks.load).not.toHaveBeenCalled();
    }
);
