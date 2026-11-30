// SPDX-License-Identifier: MPL-2.0

import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import {
    VRCC_NOTIFICATION_FILTERS,
    type VrccNotificationFilter
} from './vrccNotificationFilters';

export function VrccNotificationFilterCapsule({
    value,
    onChange
}: {
    value: VrccNotificationFilter;
    onChange(value: VrccNotificationFilter): void;
}) {
    const { t } = useTranslation();
    return (
        <div className="flex min-w-0 justify-end px-4 pt-2 pb-1">
            <div className="max-w-full overflow-x-auto">
                <div
                    role="group"
                    aria-label={t(
                        'side_panel.notification_center.vrcc_filter.label'
                    )}
                    className="border-border/60 bg-muted/20 divide-border/50 flex w-max items-center divide-x overflow-hidden rounded-full border"
                >
                    {VRCC_NOTIFICATION_FILTERS.map((filter) => (
                        <button
                            key={filter}
                            type="button"
                            aria-pressed={value === filter}
                            onClick={() => {
                                if (value !== filter) onChange(filter);
                            }}
                            className={cn(
                                'focus-visible:ring-ring relative shrink-0 px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors focus-visible:z-10 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset',
                                value === filter
                                    ? 'bg-muted text-foreground'
                                    : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
                            )}
                        >
                            {t(
                                `side_panel.notification_center.vrcc_filter.${filter}`
                            )}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}
