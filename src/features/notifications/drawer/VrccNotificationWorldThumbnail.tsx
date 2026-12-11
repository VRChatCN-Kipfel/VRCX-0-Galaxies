import { useEffect, useRef, useState } from 'react';

import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { subscribeVisibleWorldCover } from '@/repositories/visibleWorldCoverRepository';

import { NotificationIconDisc } from '../components/NotificationRowParts';
import { getVrccNotificationWorldId } from '../vrccNotificationTarget';

/** 图片和缓存查询都严格在本抽屉滚动视窗内触发，缺封面保留事件图标。 */
export function VrccNotificationWorldThumbnail({
    notification
}: {
    notification: NotificationRow;
}) {
    const ref = useRef<HTMLSpanElement>(null);
    const [visible, setVisible] = useState(false);
    const worldId = getVrccNotificationWorldId(notification.link);
    useEffect(() => {
        const element = ref.current;
        const root = element?.closest('[data-notification-scroll-viewport]');
        if (
            !element ||
            !root ||
            !worldId ||
            typeof IntersectionObserver === 'undefined'
        )
            return;
        const observer = new IntersectionObserver(
            (entries) => {
                setVisible(
                    entries.some(
                        (entry) =>
                            entry.isIntersecting && entry.intersectionRatio > 0
                    )
                );
            },
            { root, rootMargin: '0px', threshold: 0 }
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, [worldId]);
    const [cover, setCover] = useState<{ worldId: string; url: string } | null>(
        null
    );
    useEffect(() => {
        if (!visible || !worldId) return;
        return subscribeVisibleWorldCover(worldId, (url) =>
            setCover({ worldId, url })
        );
    }, [visible, worldId]);
    return (
        <span ref={ref} className="inline-flex shrink-0">
            <NotificationIconDisc
                notification={notification}
                imageUrl={
                    visible && cover && cover.worldId === worldId
                        ? cover.url
                        : ''
                }
            />
        </span>
    );
}
