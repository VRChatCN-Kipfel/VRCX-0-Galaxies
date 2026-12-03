// @vitest-environment jsdom

import {
    act,
    cleanup,
    fireEvent,
    render,
    screen,
    waitFor
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useRuntimeStore } from '@/state/runtimeStore';

import { GroupDialogInstancesTab } from './GroupDialogInstancesTab';

vi.mock('./GroupInstanceRows', () => ({
    isGroupInstanceFull: () => false,
    GroupInstanceRows: () => <div>Instance rows</div>
}));

const initialRuntime = useRuntimeStore.getInitialState();
afterEach(() => {
    cleanup();
    useRuntimeStore.setState(initialRuntime);
});

describe('GroupDialogInstancesTab refresh', () => {
    it('shows transport failure, disables duplicate requests and recovers on retry', async () => {
        let reject!: (error: Error) => void;
        const onRefresh = vi
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise<void>((_, fail) => {
                        reject = fail;
                    })
            )
            .mockResolvedValueOnce(undefined);
        render(
            <GroupDialogInstancesTab
                instances={[]}
                currentUserId="usr_self"
                onRefresh={onRefresh}
            />
        );
        const refresh = screen.getByRole('button', {
            name: 'common.actions.refresh'
        });
        fireEvent.click(refresh);
        expect((refresh as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(refresh);
        expect(onRefresh).toHaveBeenCalledTimes(1);
        await act(async () => reject(new Error('Network unavailable')));
        expect(screen.getByRole('alert').textContent).toBe(
            'Network unavailable'
        );
        expect((refresh as HTMLButtonElement).disabled).toBe(false);
        fireEvent.click(refresh);
        await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
        expect(onRefresh).toHaveBeenCalledTimes(2);
    });

    it('shows authoritative runtime failure even when the command resolves and recovers with the runtime', async () => {
        const onRefresh = vi.fn().mockResolvedValue(undefined);
        render(
            <GroupDialogInstancesTab
                instances={[]}
                currentUserId="usr_self"
                onRefresh={onRefresh}
            />
        );
        fireEvent.click(
            screen.getByRole('button', { name: 'common.actions.refresh' })
        );
        await act(async () => {
            useRuntimeStore.getState().setGroupInstancesState({
                status: 'error',
                error: 'Instance API failed'
            });
        });
        expect(screen.getByRole('alert').textContent).toBe(
            'Instance API failed'
        );
        act(() =>
            useRuntimeStore
                .getState()
                .setGroupInstancesState({ status: 'running', error: '' })
        );
        expect(
            (
                screen.getByRole('button', {
                    name: 'common.actions.refresh'
                }) as HTMLButtonElement
            ).disabled
        ).toBe(true);
        act(() =>
            useRuntimeStore
                .getState()
                .setGroupInstancesState({ status: 'ready', error: '' })
        );
        expect(screen.queryByRole('alert')).toBeNull();
        expect(
            (
                screen.getByRole('button', {
                    name: 'common.actions.refresh'
                }) as HTMLButtonElement
            ).disabled
        ).toBe(false);
    });
});
