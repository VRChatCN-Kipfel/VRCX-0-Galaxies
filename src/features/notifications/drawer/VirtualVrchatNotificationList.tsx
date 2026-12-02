import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useVirtualSidebarRows } from '@/components/sidebar/useVirtualSidebarRows';

import { NotificationGroupBranch } from '../components/NotificationGroupBranch';
import { NotificationGroupSummary } from '../components/NotificationGroupSummary';
import {
    foldNotifications,
    type NotificationFold
} from '../notificationGroups';
import {
    NOTIFICATION_LIFECYCLE_ORDER,
    type NotificationDrawerEntry,
    type NotificationDrawerGroups,
    type NotificationLifecycleBucket
} from './notificationDrawerBuckets';

type Entry = { key: string; bucket: NotificationLifecycleBucket } & (
    | { kind: 'header'; count: number }
    | { kind: 'fold'; fold: NotificationFold<NotificationDrawerEntry> }
);
const estimateSize = (entry: Entry) => (entry.kind === 'header' ? 36 : 100);

export function useVirtualVrchatNotificationRows(
    groups: NotificationDrawerGroups,
    resetKey: string
) {
    const entries = useMemo(() => {
        const result: Entry[] = [];
        for (const bucket of NOTIFICATION_LIFECYCLE_ORDER) {
            const items = groups[bucket];
            if (!items.length) continue;
            result.push({
                kind: 'header',
                key: `vrchat:${bucket}:header`,
                bucket,
                count: items.length
            });
            for (const fold of foldNotifications(
                items,
                (entry) => entry.notification,
                (entry) => entry.isUnseen
            )) {
                result.push({
                    kind: 'fold',
                    bucket,
                    fold,
                    key: `vrchat:${bucket}:${fold.kind === 'single' ? fold.item.notification.id : fold.runKey}`
                });
            }
        }
        return result;
    }, [groups]);
    const [keepMountedKey, setKeepMountedKey] = useState<string | null>(null);
    const virtual = useVirtualSidebarRows(entries, estimateSize, {
        overscan: 8,
        preserveScrollAnchor: true,
        resetKey,
        keepMountedKey
    });
    return { ...virtual, entries, setKeepMountedKey };
}

export function VirtualVrchatNotificationList({
    virtual,
    renderHeader,
    renderRow
}: {
    virtual: ReturnType<typeof useVirtualVrchatNotificationRows>;
    renderHeader(bucket: NotificationLifecycleBucket, count: number): ReactNode;
    renderRow(
        bucket: NotificationLifecycleBucket,
        entry: NotificationDrawerEntry,
        nested?: boolean
    ): ReactNode;
}) {
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(
        () => new Set()
    );
    const toggle = (key: string) =>
        setExpanded((current) => {
            const next = new Set(current);
            if (!next.delete(key)) next.add(key);
            return next;
        });
    // Evicted pages must also release their expansion keys.
    useEffect(() => {
        const keys = new Set(
            virtual.entries.flatMap((entry) =>
                entry.kind === 'fold' && entry.fold.kind === 'group'
                    ? [entry.fold.runKey]
                    : []
            )
        );
        setExpanded((current) => {
            const next = new Set([...current].filter((key) => keys.has(key)));
            return next.size === current.size ? current : next;
        });
    }, [virtual.entries]);
    const rootRef = useRef<HTMLDivElement>(null);
    const { setKeepMountedKey } = virtual;
    useEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        const update = () => {
            const active =
                root.querySelector('[data-popup-open]') ??
                (root.contains(document.activeElement)
                    ? document.activeElement
                    : null);
            setKeepMountedKey(
                active
                    ?.closest('[data-virtual-vrchat-key]')
                    ?.getAttribute('data-virtual-vrchat-key') ?? null
            );
        };
        document.addEventListener('focusin', update);
        document.addEventListener('focusout', update);
        const observer = new MutationObserver(update);
        observer.observe(root, {
            subtree: true,
            attributes: true,
            attributeFilter: ['data-popup-open']
        });
        return () => {
            document.removeEventListener('focusin', update);
            document.removeEventListener('focusout', update);
            observer.disconnect();
            setKeepMountedKey(null);
        };
    }, [setKeepMountedKey]);
    return (
        <div
            ref={rootRef}
            className="relative"
            data-virtual-vrchat-list
            style={{ height: virtual.totalSize, overflowAnchor: 'none' }}
        >
            {virtual.virtualItems.map((item) => {
                const entry = item.row!;
                const fold = entry.kind === 'fold' ? entry.fold : null;
                return (
                    <div
                        key={entry.key}
                        ref={virtual.getRowRef(entry.key)}
                        data-virtual-vrchat-key={entry.key}
                        className="absolute top-0 left-0 flow-root w-full"
                        style={{ transform: `translateY(${item.start}px)` }}
                    >
                        {entry.kind === 'header' ? (
                            renderHeader(entry.bucket, entry.count)
                        ) : fold?.kind === 'single' ? (
                            renderRow(entry.bucket, fold.item)
                        ) : fold?.kind === 'group' ? (
                            <>
                                <NotificationGroupSummary
                                    variant="drawer"
                                    rows={fold.items.map(
                                        (item) => item.notification
                                    )}
                                    unseen={fold.items.some(
                                        (item) => item.isUnseen
                                    )}
                                    expanded={expanded.has(fold.runKey)}
                                    onToggle={() => toggle(fold.runKey)}
                                />
                                {expanded.has(fold.runKey) ? (
                                    <NotificationGroupBranch
                                        variant="drawer"
                                        items={fold.items}
                                        getKey={(item) =>
                                            String(item.notification.id)
                                        }
                                        renderItem={(item) =>
                                            renderRow(entry.bucket, item, true)
                                        }
                                    />
                                ) : null}
                            </>
                        ) : null}
                    </div>
                );
            })}
        </div>
    );
}
