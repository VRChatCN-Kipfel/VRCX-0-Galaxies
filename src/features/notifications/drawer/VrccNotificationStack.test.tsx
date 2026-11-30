// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { VrccNotificationStack } from './VrccNotificationStack';
afterEach(cleanup);
it('toggles the stack without rerendering its parent or already-created row children', () => {
    const parentRender = vi.fn();
    const childRender = vi.fn();
    function Row() {
        childRender();
        return <span>row content</span>;
    }
    function Parent() {
        parentRender();
        return (
            <VrccNotificationStack
                rows={[
                    { id: 'a', type: 'vrcc.note.mutual' },
                    { id: 'b', type: 'vrcc.note.mutual' }
                ]}
            >
                <Row />
            </VrccNotificationStack>
        );
    }
    render(<Parent />);
    const parentCount = parentRender.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText('row content')).toBeTruthy();
    const childCount = childRender.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    expect(parentRender).toHaveBeenCalledTimes(parentCount);
    expect(childRender).toHaveBeenCalledTimes(childCount);
});
