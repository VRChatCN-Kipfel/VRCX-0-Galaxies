import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useVirtualSidebarRows } from '@/components/sidebar/useVirtualSidebarRows';
import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';

import { NotificationGroupBranch } from '../components/NotificationGroupBranch';
import type { VrccDateSection } from './vrccNotificationDates';
import { VrccNotificationStack } from './VrccNotificationStack';
import type { VrccNotificationStack as Stack } from './vrccNotificationStacks';

type Section = VrccDateSection & { stacks: Stack[] };
type Entry = {
    key: string;
    headerIndex: number;
    section: Section;
} & ({ kind: 'date' } | { kind: 'stack'; stack: Stack });

const estimateSize = (entry: Entry) => (entry.kind === 'date' ? 40 : 100);

/** Date headers and stacks share the sidebar's measured layout and keyed anchor. */
export function useVirtualVrccNotificationRows(
    sections: Section[],
    resetKey: string
) {
    const entries = useMemo(() => {
        const result: Entry[] = [];
        for (const section of sections) {
            const headerIndex = result.length;
            const sectionKey = `vrcc:${section.key}`;
            result.push({
                kind: 'date',
                key: `${sectionKey}:date`,
                section,
                headerIndex
            });
            for (const stack of section.stacks) {
                result.push({
                    kind: 'stack',
                    key: `vrcc:${section.key}:${stack.key}`,
                    section,
                    headerIndex,
                    stack
                });
            }
        }
        return result;
    }, [sections]);
    const [keepMountedKey, setKeepMountedKey] = useState<string | null>(null);
    const virtual = useVirtualSidebarRows(entries, estimateSize, {
        overscan: 8,
        preserveScrollAnchor: true,
        resetKey,
        keepMountedKey
    });
    // Store only expansion booleans, not mounted trees. Stack toggles stay local.
    const expansion = useRef(new Map<string, boolean>());
    useEffect(() => {
        const keys = new Set(entries.map((entry) => entry.key));
        for (const key of expansion.current.keys()) {
            if (!keys.has(key)) expansion.current.delete(key);
        }
    }, [entries]);
    return { ...virtual, entries, expansion, setKeepMountedKey };
}

type VirtualRows = ReturnType<typeof useVirtualVrccNotificationRows>;

export function VirtualVrccNotificationList({
    virtual,
    renderDate,
    renderRow
}: {
    virtual: VirtualRows;
    renderDate(section: VrccDateSection): ReactNode;
    renderRow(row: NotificationRow): ReactNode;
}) {
    const rootRef = useRef<HTMLDivElement>(null);
    const { setKeepMountedKey } = virtual;
    useEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        const update = () => {
            // Base UI menus portal their content; retain the trigger's row until
            // close/focus return, even when focus is outside the scroll viewport.
            const popup = root.querySelector('[data-popup-open]');
            const focused = root.contains(document.activeElement)
                ? document.activeElement
                : null;
            const row = (popup ?? focused)?.closest(
                '[data-virtual-notification-key]'
            );
            setKeepMountedKey(
                row?.getAttribute('data-virtual-notification-key') ?? null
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
    const first =
        virtual.entries[
            Math.min(virtual.firstVisibleIndex, virtual.entries.length - 1)
        ];
    const sticky =
        first && virtual.firstVisibleIndex > first.headerIndex
            ? virtual.entries[first.headerIndex]
            : null;
    return (
        <div ref={rootRef}>
            {sticky ? (
                <div
                    className="sticky top-0 z-20 h-0"
                    data-virtual-notification-sticky
                >
                    {renderDate(sticky.section)}
                </div>
            ) : null}
            <div
                className="relative"
                style={{ height: virtual.totalSize, overflowAnchor: 'none' }}
                data-virtual-notification-list
            >
                {virtual.virtualItems.map((item) => {
                    const entry = item.row!;
                    return (
                        <div
                            key={entry.key}
                            ref={virtual.getRowRef(entry.key)}
                            data-virtual-notification-key={entry.key}
                            className="absolute top-0 left-0 flow-root w-full"
                            style={{ transform: `translateY(${item.start}px)` }}
                        >
                            {entry.kind === 'date' ? (
                                <div
                                    aria-hidden={
                                        entry.key === sticky?.key || undefined
                                    }
                                >
                                    {renderDate(entry.section)}
                                </div>
                            ) : entry.stack.rows.length === 1 ? (
                                renderRow(entry.stack.rows[0]!)
                            ) : (
                                <VrccNotificationStack
                                    rows={entry.stack.rows}
                                    expansionState={{
                                        initial:
                                            virtual.expansion.current.get(
                                                entry.key
                                            ) ?? false,
                                        save: (expanded) =>
                                            virtual.expansion.current.set(
                                                entry.key,
                                                expanded
                                            )
                                    }}
                                >
                                    <NotificationGroupBranch
                                        variant="drawer"
                                        items={entry.stack.rows}
                                        getKey={(row) => String(row.id)}
                                        renderItem={renderRow}
                                    />
                                </VrccNotificationStack>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
