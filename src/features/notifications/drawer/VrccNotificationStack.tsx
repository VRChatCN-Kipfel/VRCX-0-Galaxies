import { useState, type ReactNode } from 'react';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { Collapsible, CollapsibleContent } from '@/ui/shadcn/collapsible';

import { VrccNotificationStackSummary } from './VrccNotificationStackSummary';

/** 展开状态只属于这一组，点击不触发整个通知抽屉重渲染。 */
export function VrccNotificationStack({
    rows,
    children
}: {
    rows: readonly NotificationRow[];
    children: ReactNode;
}) {
    const [expanded, setExpanded] = useState(false);
    return (
        <Collapsible open={expanded} className="border-border/50 border-b">
            <VrccNotificationStackSummary
                rows={rows}
                expanded={expanded}
                onToggle={() => setExpanded((value) => !value)}
            />
            <CollapsibleContent className="h-(--collapsible-panel-height) overflow-hidden transition-[height,opacity] duration-350 ease-in-out data-ending-style:h-0 data-ending-style:opacity-0 data-starting-style:h-0 data-starting-style:opacity-0 motion-reduce:transition-none">
                {children}
            </CollapsibleContent>
        </Collapsible>
    );
}
