import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';

export type VrccDateSection = {
    key: string;
    label: 'today' | 'yesterday' | 'date' | 'unknown';
    timestamp: number | null;
    rows: NotificationRow[];
};

function localDay(date: Date): string {
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

/** 按本机日历日期分节，保留输入顺序；跨夏令时不使用固定24小时差。 */
export function sectionVrccNotifications(
    rows: readonly NotificationRow[],
    nowMs: number
): VrccDateSection[] {
    const today = new Date(nowMs);
    const yesterday = new Date(nowMs);
    yesterday.setDate(yesterday.getDate() - 1);
    const sections: VrccDateSection[] = [];
    for (const row of rows) {
        const raw = row.createdAt ?? row.created_at;
        const timestamp =
            typeof raw === 'number'
                ? raw
                : typeof raw === 'string' && raw.trim()
                  ? Date.parse(raw)
                  : NaN;
        const valid = Number.isFinite(timestamp);
        const key = valid ? localDay(new Date(timestamp)) : 'unknown';
        const previous = sections.at(-1);
        if (previous?.key === key) {
            previous.rows.push(row);
            continue;
        }
        sections.push({
            key,
            label: !valid
                ? 'unknown'
                : key === localDay(today)
                  ? 'today'
                  : key === localDay(yesterday)
                    ? 'yesterday'
                    : 'date',
            timestamp: valid ? timestamp : null,
            rows: [row]
        });
    }
    return sections;
}
