// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { NotificationDiagnosticsWarning } from './NotificationDiagnosticsWarning';
import type { NotificationDiagnosticsState } from './useNotificationDiagnostics';

const labels = {
    anomalyWarning: (count: number) =>
        `当前来源历史中有${count}条异常存储行，已排除；数量不按搜索条件统计`,
    notRefreshed: '诊断未刷新',
    retry: '重试诊断'
};
const diagnostics = (
    status: NotificationDiagnosticsState['status'] = 'ready'
): NotificationDiagnosticsState => ({
    status,
    retry: vi.fn(),
    data: {
        bySource: {
            vrchat: {
                nullCount: 1,
                nonintegerCount: 2,
                outofrangeCount: 3,
                totalCount: 6
            },
            vrcc: {
                nullCount: 0,
                nonintegerCount: 0,
                outofrangeCount: 0,
                totalCount: 0
            }
        },
        queriedAt: '2026-01-01T00:00:00.000Z'
    }
});
afterEach(cleanup);
it('shows the selected source physical-row count and explicit search-independent wording', () => {
    const state = diagnostics();
    const { rerender } = render(
        <NotificationDiagnosticsWarning
            source="vrchat"
            diagnostics={state}
            labels={labels}
        />
    );
    expect(screen.getByRole('status').textContent).toBe(
        labels.anomalyWarning(6)
    );
    rerender(
        <NotificationDiagnosticsWarning
            source="vrcc"
            diagnostics={state}
            labels={labels}
        />
    );
    expect(screen.queryByRole('status')).toBeNull();
});
it('never represents failed unknown diagnostics as a confirmed zero', () => {
    const state = { ...diagnostics('error'), data: null };
    render(
        <NotificationDiagnosticsWarning
            source="vrcc"
            diagnostics={state}
            labels={labels}
        />
    );
    expect(screen.getByText('诊断未刷新')).toBeTruthy();
    expect(screen.queryByText(/0条/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试诊断' }));
    expect(state.retry).toHaveBeenCalledTimes(1);
});
it('retains an anomaly warning alongside failed refresh and hides initial loading', () => {
    const { rerender } = render(
        <NotificationDiagnosticsWarning
            source="vrchat"
            diagnostics={diagnostics('error')}
            labels={labels}
        />
    );
    expect(screen.getByText(labels.anomalyWarning(6))).toBeTruthy();
    expect(screen.getByText('诊断未刷新')).toBeTruthy();
    rerender(
        <NotificationDiagnosticsWarning
            source="vrchat"
            diagnostics={{ ...diagnostics('loading'), data: null }}
            labels={labels}
        />
    );
    expect(screen.queryByRole('status')).toBeNull();
});
