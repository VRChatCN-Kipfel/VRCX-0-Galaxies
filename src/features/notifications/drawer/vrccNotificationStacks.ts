import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { resolveVrccNotificationEvent } from '@/shared/utils/vrccNotificationEvent';

import { getVrccNotificationTarget } from '../vrccNotificationTarget';

function stackEventKey(row: NotificationRow): string {
    const event = resolveVrccNotificationEvent(row);
    if (!event || event === 'about') return '';
    const target = getVrccNotificationTarget(row);
    if (target.kind === 'external') {
        const url = new URL(target.url);
        const path = url.pathname.replace(/\/$/, '');
        // 官网或仅指定页签的链接无法区分同类事件涉及的人或内容。
        if (
            !path ||
            (path === '/match' &&
                !url.hash &&
                [...url.searchParams.keys()].every((key) => key === 'tab'))
        )
            return '';
    } else if (target.kind === 'tab' && target.tab === 'mutuals') {
        return '';
    }
    return JSON.stringify([event, target]);
}

export type VrccNotificationStack = { key: string; rows: NotificationRow[] };

/** 在单个日期节内折叠连续同事件通知。目标也必须相同，未知事件保持独立。 */
export function stackVrccNotifications(
    rows: readonly NotificationRow[]
): VrccNotificationStack[] {
    const stacks: VrccNotificationStack[] = [];
    let previousEvent = '';
    for (const row of rows) {
        const event = stackEventKey(row);
        const previous = stacks.at(-1);
        if (event && event === previousEvent && previous)
            previous.rows.push(row);
        else stacks.push({ key: String(row.id ?? stacks.length), rows: [row] });
        previousEvent = event;
    }
    return stacks;
}
