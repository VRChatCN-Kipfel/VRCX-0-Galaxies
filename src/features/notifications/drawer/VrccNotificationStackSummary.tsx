import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { isUnseenNotification } from '@/shared/utils/notificationSeen';
import { resolveVrccNotificationEvent } from '@/shared/utils/vrccNotificationEvent';

import { NotificationIconDisc } from '../components/NotificationRowParts';
import { getNotificationTypeLabel } from './notificationDrawerRowUtils';

export function VrccNotificationStackSummary({
    rows,
    expanded,
    onToggle
}: {
    rows: readonly NotificationRow[];
    expanded: boolean;
    onToggle(): void;
}) {
    const { t } = useTranslation();
    const first = rows[0];
    if (!first) return null;
    const label =
        resolveVrccNotificationEvent(first).kind === 'cross'
            ? t('view.notification.filters.vrcc.cross')
            : getNotificationTypeLabel(first, t);
    const unseen = rows.some(isUnseenNotification);
    const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
    return (
        <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-(--state-hover-surface)"
        >
            <span className="flex w-2 shrink-0 justify-center">
                {unseen ? (
                    <span className="bg-primary size-2 rounded-full">
                        <span className="sr-only">
                            {t('view.notification.feed.unread')}
                        </span>
                    </span>
                ) : null}
            </span>
            <NotificationIconDisc notification={first} imageUrl="" />
            <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {label}{' '}
                <span className="text-muted-foreground text-xs tabular-nums">
                    · {rows.length}
                </span>
            </span>
            <span className="text-muted-foreground text-xs">
                {t(
                    `view.notification.feed.group.${expanded ? 'collapse' : 'expand'}`
                )}
            </span>
            <Chevron className="text-muted-foreground size-3.5 shrink-0" />
        </button>
    );
}
