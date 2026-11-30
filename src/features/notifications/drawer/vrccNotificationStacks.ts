import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { resolveVrccNotificationEvent } from '@/shared/utils/vrccNotificationEvent';

export type VrccNotificationStack = { key: string; rows: NotificationRow[] };

/** 在单个日期节内折叠连续同事件通知。目标也必须相同，未知事件保持独立。 */
export function stackVrccNotifications(
    rows: readonly NotificationRow[]
): VrccNotificationStack[] {
    const stacks: VrccNotificationStack[] = [];
    let previousEvent = '';
    for (const row of rows) {
        const kind = resolveVrccNotificationEvent(row).kind;
        // about 可能是不同检查，保持单条；目标链接区分地图/动态。
        const event =
            kind && kind !== 'about'
                ? JSON.stringify([kind, row.link ?? ''])
                : '';
        const previous = stacks.at(-1);
        if (event && event === previousEvent && previous)
            previous.rows.push(row);
        else stacks.push({ key: String(row.id ?? stacks.length), rows: [row] });
        previousEvent = event;
    }
    return stacks;
}
