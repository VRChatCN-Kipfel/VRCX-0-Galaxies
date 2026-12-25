// @vitest-environment jsdom
import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import {
    queryVrccNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';
import { useVrcNotificationStore } from '@/state/vrcNotificationStore';

import { NotificationDrawerList } from './NotificationDrawerList';

vi.mock(
    '@/repositories/notificationPersistenceRepository',
    async (importOriginal) => ({
        ...(await importOriginal<
            typeof import('@/repositories/notificationPersistenceRepository')
        >()),
        queryVrccNotifications: vi.fn()
    })
);
vi.mock('../useNotificationActorImage', () => ({
    useNotificationActorImage: () => ''
}));
let intersect!: IntersectionObserverCallback;
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    useVrcNotificationStore.setState({
        rows: [],
        unseenCount: 0,
        vrccUnseenCount: 0
    });
});
const at = '2026-10-01T00:00:00Z';
function setup() {
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            constructor(cb: IntersectionObserverCallback) {
                intersect = cb;
            }
            observe() {}
            disconnect() {}
        }
    );
    const db = Array.from({ length: 102 }, (_, i) => ({
        id: `vrcc_${String(102 - i).padStart(4, '0')}`,
        source: 'vrcc',
        type: 'vrcc.notice',
        createdAt: at,
        message: i % 2 ? `alpha ${i}` : `unmatched ${i}`
    }));
    db.push({
        id: 'beta',
        source: 'vrcc',
        type: 'vrcc.notice',
        createdAt: at,
        message: 'beta only'
    });
    vi.mocked(queryVrccNotifications).mockImplementation(
        async ({ search = '', before, limit = 50 }) =>
            db
                .filter(
                    (row) =>
                        (!search || String(row.message).includes(search)) &&
                        (!before || String(row.id) < before.id)
                )
                .slice(0, limit)
    );
    useVrcNotificationStore.setState({
        rows: [
            {
                id: 'store',
                source: 'vrcc',
                type: 'vrcc.notice',
                message: 'store unmatched'
            }
        ]
    });
    const result = render(
        <NotificationDrawerList
            categories={{
                friend: { unseen: [], recent: [] },
                group: { unseen: [], recent: [] },
                other: { unseen: [], recent: [] }
            }}
            currentUserId="usr_test"
            canInviteFromCurrentLocation={false}
            handlers={{
                onAcceptFriendRequest: vi.fn(),
                onAcceptRequestInvite: vi.fn(),
                onDeleteNotification: vi.fn(),
                onHideNotification: vi.fn(),
                onJoinQueueReady: vi.fn(),
                onMarkSeen: vi.fn(),
                onOpenGroupModeration: vi.fn(),
                onSendInviteResponseWithMessage: vi.fn(),
                onSendNotificationResponse: vi.fn()
            }}
            onNavigateToTable={vi.fn()}
        />
    );
    fireEvent.click(screen.getByRole('tab', { name: 'vrcc.title' }));
    return result;
}
function search(query: string) {
    const input = screen.getByRole('textbox', {
        name: 'side_panel.notification_center.vrcc_filter.search'
    });
    fireEvent.change(input, { target: { value: query } });
    fireEvent.keyDown(input, { key: 'Enter' });
}
it('continues matching search pages with before and clears the window immediately on keyword change', async () => {
    setup();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    search('alpha');
    await waitFor(() => expect(screen.getByText('alpha 1')).toBeTruthy());
    expect(screen.queryByText('store unmatched')).toBeNull();
    expect(screen.queryByText('unmatched 0')).toBeNull();
    await act(async () =>
        intersect(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            {} as IntersectionObserver
        )
    );
    await waitFor(() =>
        expect(
            screen.getByText('side_panel.notification_center.no_more_history')
        ).toBeTruthy()
    );
    expect(
        vi
            .mocked(queryVrccNotifications)
            .mock.calls.some(
                ([query]) =>
                    query.search === 'alpha' &&
                    query.before?.id === 'vrcc_0003' &&
                    query.limit === 50
            )
    ).toBe(true);
    expect(
        vi
            .mocked(queryVrccNotifications)
            .mock.calls.every(([query]) => (query.limit ?? 0) <= 50)
    ).toBe(true);
    let resolveBeta!: (rows: NotificationRow[]) => void;
    vi.mocked(queryVrccNotifications).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveBeta = resolve;
            })
    );
    search('beta');
    expect(screen.queryByText('alpha 1')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(
        'side_panel.notification_center.vrcc_filter.searching'
    );
    expect(
        screen.queryByText(
            'side_panel.notification_center.vrcc_filter.search_empty'
        )
    ).toBeNull();
    await act(async () =>
        resolveBeta([
            {
                id: 'beta',
                source: 'vrcc',
                type: 'vrcc.notice',
                createdAt: at,
                message: 'beta only'
            }
        ])
    );
    expect(screen.getByText('beta only')).toBeTruthy();
    expect(screen.queryByText('alpha 1')).toBeNull();
});
it('uses a single short backend page for a sparse category', async () => {
    setup();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    const queries = vi.mocked(queryVrccNotifications);
    queries.mockClear();
    queries.mockResolvedValueOnce([
        {
            id: 'vrcc_map',
            source: 'vrcc',
            type: 'vrcc.notice',
            eventKind: 'map',
            createdAt: at,
            message: 'filtered map'
        }
    ]);
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.vrcc_filter.maps'
        })
    );
    expect(screen.queryByText('unmatched 0')).toBeNull();
    await waitFor(() => expect(screen.getByText('filtered map')).toBeTruthy());
    expect(queries).toHaveBeenCalledExactlyOnceWith({
        userId: 'usr_test',
        vrccKinds: ['map'],
        before: undefined,
        limit: 50
    });
    expect(
        screen.getByText('side_panel.notification_center.no_more_history')
    ).toBeTruthy();
});

it('distinguishes search failure from empty, retries the keyword, and clears search back to history', async () => {
    setup();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    vi.mocked(queryVrccNotifications).mockRejectedValueOnce(
        new Error('offline')
    );
    search('alpha');
    await waitFor(() =>
        expect(
            screen.getByRole('button', { name: /vrcc_filter.search_error/ })
        ).toBeTruthy()
    );
    expect(
        screen.queryByText(
            'side_panel.notification_center.vrcc_filter.search_empty'
        )
    ).toBeNull();
    fireEvent.click(
        screen.getByRole('button', { name: /vrcc_filter.search_error/ })
    );
    await waitFor(() => expect(screen.getByText('alpha 1')).toBeTruthy());
    expect(
        vi.mocked(queryVrccNotifications).mock.calls.at(-1)?.[0].search
    ).toBe('alpha');
    fireEvent.click(
        screen.getByRole('button', {
            name: 'side_panel.notification_center.vrcc_filter.search_clear'
        })
    );
    await waitFor(() => expect(screen.getByText('unmatched 0')).toBeTruthy());
    expect(
        vi.mocked(queryVrccNotifications).mock.calls.at(-1)?.[0].search
    ).toBeUndefined();
});
