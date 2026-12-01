import { useState, type ReactNode } from 'react';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { Collapsible, CollapsibleContent } from '@/ui/shadcn/collapsible';

import { VrccNotificationStackSummary } from './VrccNotificationStackSummary';

/** 展开状态只属于这一组，点击不触发整个通知抽屉重渲染。 */
export function VrccNotificationStack({
    rows,
    children,
    expansionState
}: {
    rows: readonly NotificationRow[];
    children: ReactNode;
    /** Virtual lists restore state on remount without rerendering their parent. */
    expansionState?: { initial: boolean; save(expanded: boolean): void };
}) {
    const [expanded, setExpanded] = useState(expansionState?.initial ?? false);
    function toggle() {
        const next = !expanded;
        expansionState?.save(next);
        setExpanded(next);
    }
    return (
        <Collapsible open={expanded} className="border-border/50 border-b">
            <VrccNotificationStackSummary
                rows={rows}
                expanded={expanded}
                onToggle={toggle}
            />
            <CollapsibleContent className="h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-350 ease-in-out data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0 motion-reduce:transition-none">
                {children}
            </CollapsibleContent>
        </Collapsible>
    );
}
