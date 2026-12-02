// SPDX-License-Identifier: MPL-2.0

import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from '@/ui/shadcn/button';
import { Input } from '@/ui/shadcn/input';

import {
    VRCC_NOTIFICATION_FILTERS,
    type VrccNotificationFilter
} from './vrccNotificationFilters';

export function VrccNotificationFilterCapsule({
    value,
    onChange,
    query,
    onQueryChange
}: {
    value: VrccNotificationFilter;
    onChange(value: VrccNotificationFilter): void;
    query: string;
    onQueryChange(query: string): void;
}) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState(query);
    const [focused, setFocused] = useState(false);
    const composing = useRef(false);
    const submittedQuery = useRef(query);
    useEffect(() => {
        submittedQuery.current = query;
    }, [query]);
    const expanded = focused || draft.length > 0;
    function submitQuery(nextQuery: string) {
        if (submittedQuery.current === nextQuery) return;
        submittedQuery.current = nextQuery;
        onQueryChange(nextQuery);
    }
    function clearSearch() {
        setDraft('');
        submitQuery('');
    }
    return (
        <div
            data-tour="notification-center-filters"
            className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 pt-2 pb-1"
        >
            <div className="max-w-[48%] min-w-0 flex-1">
                <div
                    className={cn(
                        'relative max-w-full transition-[width] duration-350 ease-in-out motion-reduce:transition-none',
                        expanded ? 'w-96' : 'w-40'
                    )}
                >
                    <Search className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2" />
                    <Input
                        value={draft}
                        onChange={(event) => {
                            setDraft(event.target.value);
                            if (
                                !composing.current &&
                                !event.target.value.trim()
                            )
                                submitQuery('');
                        }}
                        onFocus={() => setFocused(true)}
                        onBlur={() => {
                            setFocused(false);
                            if (!composing.current) submitQuery(draft.trim());
                        }}
                        onCompositionStart={() => {
                            composing.current = true;
                        }}
                        onCompositionEnd={() => {
                            composing.current = false;
                        }}
                        onKeyDown={(event) => {
                            if (
                                event.key === 'Enter' &&
                                !composing.current &&
                                !event.nativeEvent.isComposing
                            )
                                submitQuery(draft.trim());
                            if (event.key === 'Escape') {
                                event.stopPropagation();
                                clearSearch();
                            }
                        }}
                        placeholder={t(
                            'side_panel.notification_center.vrcc_filter.search'
                        )}
                        aria-label={t(
                            'side_panel.notification_center.vrcc_filter.search'
                        )}
                        className="h-7 pr-7 pl-7 text-xs"
                    />
                    {draft ? (
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="absolute top-1/2 right-0.5 size-6 -translate-y-1/2"
                            aria-label={t(
                                'side_panel.notification_center.vrcc_filter.search_clear'
                            )}
                            // Keep the input focused so blur cannot submit the old draft first.
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={clearSearch}
                        >
                            <X className="size-3" />
                        </Button>
                    ) : null}
                </div>
            </div>
            <div className="ml-auto max-w-full shrink-0 overflow-x-auto">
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
