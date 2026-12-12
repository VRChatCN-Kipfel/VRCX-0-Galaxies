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
                rows={Array.from({ length: 250 }, (_, index) => ({
                    id: String(index),
                    source: 'vrcc',
                    type: 'vrcc.notice',
                    eventKind: 'cross'
                }))}
                expansionState={{ initial: false, save: vi.fn() }}
            >
                {Array.from({ length: 250 }, (_, index) => (
                    <Row key={index} />
                ))}
            </VrccNotificationStack>
        );
    }
    render(<Parent />);
    const parentCount = parentRender.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getAllByText('row content')).toHaveLength(250);
    const childCount = childRender.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    expect(parentRender).toHaveBeenCalledTimes(parentCount);
    expect(childRender).toHaveBeenCalledTimes(childCount);
});
