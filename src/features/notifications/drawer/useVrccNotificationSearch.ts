import { useCallback, useEffect, useState } from 'react';

import {
    queryVrccNotifications,
    type NotificationRow
} from '@/repositories/notificationPersistenceRepository';

type SearchResult = {
    userId?: string;
    query: string;
    rows: NotificationRow[];
    status: 'loading' | 'ready' | 'error';
};

/** 搜索结果独立于通知 store，旧账号和旧关键词的迟到响应不会覆盖当前结果。 */
export function useVrccNotificationSearch(
    userId: string | undefined,
    query: string,
    enabled: boolean,
    revision: readonly NotificationRow[]
) {
    const [result, setResult] = useState<SearchResult | null>(null);
    const [attempt, setAttempt] = useState(0);
    const retry = useCallback(() => setAttempt((value) => value + 1), []);
    useEffect(() => {
        if (!enabled || !query || !userId) return;
        let cancelled = false;
        setResult({ userId, query, rows: [], status: 'loading' });
        void queryVrccNotifications({ userId, search: query }).then(
            (rows) => {
                if (!cancelled)
                    setResult({ userId, query, rows, status: 'ready' });
            },
            () => {
                if (!cancelled)
                    setResult({ userId, query, rows: [], status: 'error' });
            }
        );
        return () => {
            cancelled = true;
        };
    }, [userId, query, enabled, revision, attempt]);
    if (!query) return null;
    if (!userId) return { rows: [], status: 'ready' as const, retry };
    if (!enabled || result?.userId !== userId || result.query !== query) {
        return { rows: [], status: 'loading' as const, retry };
    }
    return { ...result, retry };
}
