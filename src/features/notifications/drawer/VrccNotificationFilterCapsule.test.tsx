// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
        expect(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.daily',
                pressed: false
            })
        ).toBeTruthy();
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(onQueryChange).not.toHaveBeenCalled();
        fireEvent.keyDown(input, { key: 'Enter' });
        expect(onQueryChange).toHaveBeenLastCalledWith('Skywell');
        fireEvent.blur(input);
        expect(onQueryChange).toHaveBeenCalledTimes(1);
        fireEvent.keyDown(input, { key: 'Escape' });
        expect(onQueryChange).toHaveBeenLastCalledWith('');
        expect((input as HTMLInputElement).value).toBe('');
    });
    it('submits trimmed drafts on blur and deduplicates Enter followed by blur', async () => {
        const user = userEvent.setup();
        const onQueryChange = vi.fn();
        const onChange = vi.fn();
        render(
            <VrccNotificationFilterCapsule
                value="all"
                onChange={onChange}
                query=""
                onQueryChange={onQueryChange}
            />
        );
        const input = screen.getByRole('textbox');
        await user.click(input);
        await user.type(input, ' Skywell ');
        expect(onQueryChange).not.toHaveBeenCalled();
        await user.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.maps'
            })
        );
        expect(onQueryChange.mock.calls).toEqual([['Skywell']]);
        expect(onChange).toHaveBeenCalledWith('maps');
        await user.click(input);
        await user.keyboard('{Enter}{Enter}');
        await user.tab();
        expect(onQueryChange.mock.calls).toEqual([['Skywell']]);
    });
    it('does not submit incomplete IME drafts on Enter or blur', () => {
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
        fireEvent.compositionStart(input);
        fireEvent.change(input, { target: { value: 'zhong' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        fireEvent.blur(input);
        expect(onQueryChange).not.toHaveBeenCalled();
        fireEvent.compositionEnd(input, { data: '中文' });
        fireEvent.change(input, { target: { value: ' 中文 ' } });
        expect(onQueryChange).not.toHaveBeenCalled();
        fireEvent.focus(input);
        fireEvent.blur(input);
        expect(onQueryChange.mock.calls).toEqual([['中文']]);
    });
    it('clears without blurring and submitting the old draft, then still allows filters', async () => {
        const user = userEvent.setup();
        const onQueryChange = vi.fn();
        const onChange = vi.fn();
        render(
            <VrccNotificationFilterCapsule
                value="all"
                onChange={onChange}
                query="submitted"
                onQueryChange={onQueryChange}
            />
        );
        const input = screen.getByRole('textbox');
        await user.click(input);
        fireEvent.change(input, { target: { value: 'old draft' } });
        await user.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.search_clear'
            })
        );
        expect(document.activeElement).toBe(input);
        expect((input as HTMLInputElement).value).toBe('');
        expect(onQueryChange.mock.calls).toEqual([['']]);
        await user.click(
            screen.getByRole('button', {
                name: 'side_panel.notification_center.vrcc_filter.maps'
            })
        );
        expect(onChange).toHaveBeenCalledWith('maps');
        expect(onQueryChange.mock.calls).toEqual([['']]);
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
