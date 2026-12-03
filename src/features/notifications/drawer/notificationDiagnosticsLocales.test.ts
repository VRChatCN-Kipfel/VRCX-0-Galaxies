import { expect, it } from 'vitest';

it('all eleven notification locales define diagnostics strings with a single count placeholder', () => {
    const modules = import.meta.glob('@/localization/*.json', {
        eager: true
    }) as Record<
        string,
        {
            default: {
                side_panel?: { notification_center?: Record<string, string> };
            };
        }
    >;
    const locales = Object.values(modules).filter(
        (module) => module.default.side_panel?.notification_center
    );
    expect(locales).toHaveLength(11);
    for (const module of locales) {
        const keys = module.default.side_panel!.notification_center!;
        expect(keys.storage_anomaly_warning).toContain('{count}');
        expect(keys.storage_anomaly_warning).not.toContain('{{count}}');
        expect(keys.storage_diagnostics_not_refreshed.length).toBeGreaterThan(
            0
        );
        expect(keys.storage_diagnostics_retry.length).toBeGreaterThan(0);
    }
});
