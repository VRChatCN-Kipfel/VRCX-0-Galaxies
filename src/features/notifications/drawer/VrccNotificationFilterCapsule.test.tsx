// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { VrccNotificationFilterCapsule } from './VrccNotificationFilterCapsule';
afterEach(cleanup);
describe('VrccNotificationFilterCapsule search', () => {
    it('submits on Enter, keeps every filter during expansion and clears on Escape', () => {
        const onQueryChange = vi.fn();
        render(
            <VrccNotificationFilterCapsule
                value="all"
                onChange={vi.fn()}
                query=""
                onQueryChange={onQueryChange}
            />
        );
        const input = screen.getByRole('textbox');
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: ' Skywell ' } });
        expect(onQueryChange).not.toHaveBeenCalled();
        expect(screen.getAllByRole('button', { pressed: false })).toHaveLength(
            4
        );
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onQueryChange).toHaveBeenLastCalledWith('Skywell');
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(onQueryChange).toHaveBeenLastCalledWith('');
        expect((input as HTMLInputElement).value).toBe('');
    });
    it('clears submitted search when erased and leaves filters interactive', () => {
        const onChange = vi.fn();
        const onQueryChange = vi.fn();
        render(
            <VrccNotificationFilterCapsule
                value="all"
                onChange={onChange}
                query="world"
                onQueryChange={onQueryChange}
            />
        );
        fireEvent.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.maps'
            })
        );
        expect(onChange).toHaveBeenCalledWith('maps');
        fireEvent.change(screen.getByRole('textbox'), {
            target: { value: '' }
        });
        expect(onQueryChange).toHaveBeenCalledWith('');
    });
});
