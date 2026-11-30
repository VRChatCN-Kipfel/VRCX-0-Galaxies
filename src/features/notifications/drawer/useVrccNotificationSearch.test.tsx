// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { queryVrccNotifications } from '@/repositories/notificationPersistenceRepository';

import { useVrccNotificationSearch } from './useVrccNotificationSearch';
vi.mock('@/repositories/notificationPersistenceRepository', () => ({
    queryVrccNotifications: vi.fn()
}));
afterEach(() => {
    cleanup();
    vi.resetAllMocks();
});
const revision: [] = [];
describe('useVrccNotificationSearch', () => {
    it('queries database history and never accepts a late previous query', async () => {
        let resolveOld!: (rows: []) => void;
        vi.mocked(queryVrccNotifications).mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveOld = resolve;
                })
        );
        vi.mocked(queryVrccNotifications).mockResolvedValueOnce([
            { id: 'old_history', type: 'vrcc.note.map' }
        ]);
        const { result, rerender } = renderHook(
            ({ query }) =>
                useVrccNotificationSearch('usr_1', query, true, revision),
            { initialProps: { query: 'first' } }
        );
        rerender({ query: 'second' });
        await waitFor(() => expect(result.current?.status).toBe('ready'));
        expect(result.current?.rows[0]?.id).toBe('old_history');
        await act(async () => {
            resolveOld([]);
        });
        expect(result.current?.rows[0]?.id).toBe('old_history');
        expect(queryVrccNotifications).toHaveBeenLastCalledWith({
            userId: 'usr_1',
            search: 'second'
        });
    });
    it('does not query empty text or a hidden source and distinguishes failure from empty', async () => {
        vi.mocked(queryVrccNotifications).mockRejectedValue(
            new Error('offline')
        );
        const { result, rerender } = renderHook(
            ({ query, enabled }) =>
                useVrccNotificationSearch('usr_1', query, enabled, revision),
            { initialProps: { query: '', enabled: true } }
        );
        expect(result.current).toBeNull();
        expect(queryVrccNotifications).not.toHaveBeenCalled();
        rerender({ query: 'world', enabled: false });
        expect(queryVrccNotifications).not.toHaveBeenCalled();
        rerender({ query: 'world', enabled: true });
        await waitFor(() => expect(result.current?.status).toBe('error'));
        rerender({ query: '', enabled: true });
        expect(result.current).toBeNull();
    });
});
