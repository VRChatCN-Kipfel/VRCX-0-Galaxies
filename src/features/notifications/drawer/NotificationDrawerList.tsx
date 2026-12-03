import { ChevronRightIcon } from 'lucide-react';
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState
} from 'react';
import { useTranslation } from 'react-i18next';

import { formatDateFilter } from '@/lib/dateTime';
import { useMinuteNowMs } from '@/lib/useMinuteNowMs';
import { useStableCommands } from '@/lib/useStableCommands';
import type { NotificationRow } from '@/repositories/notificationPersistenceRepository';
import { isUnseenNotification } from '@/shared/utils/notificationSeen';
import { isVrccNotification } from '@/shared/utils/vrccNotification';
import {
    useVrcNotificationStore,
    type NotificationBucket,
    type NotificationCategories
} from '@/state/vrcNotificationStore';
import { Spinner } from '@/ui/shadcn/spinner';

import type { NotificationRowActionHandlers } from '../notificationRowActions';
import { NotificationDiagnosticsWarning } from './NotificationDiagnosticsWarning';
import {
    groupDrawerEntries,
    NOTIFICATION_LIFECYCLE_ORDER,
    type NotificationDrawerEntry,
    type NotificationDrawerGroups,
    type NotificationLifecycleBucket
} from './notificationDrawerBuckets';
import { NotificationDrawerRow } from './NotificationDrawerRow';
import { NotificationSourceCapsule } from './NotificationSourceCapsule';
import { useNotificationDiagnostics } from './useNotificationDiagnostics';
import { usePendingNotifications } from './usePendingNotifications';
import { useVrccNotificationHistory } from './useVrccNotificationHistory';
import { useVrchatNotificationHistory } from './useVrchatNotificationHistory';
import {
    VirtualVrccNotificationList,
    useVirtualVrccNotificationRows
} from './VirtualVrccNotificationList';
import {
    VirtualVrchatNotificationList,
    useVirtualVrchatNotificationRows
} from './VirtualVrchatNotificationList';
import { sectionVrccNotifications } from './vrccNotificationDates';
import { VrccNotificationFilterCapsule } from './VrccNotificationFilterCapsule';
import {
    matchesVrccNotificationFilter,
    type VrccNotificationFilter
} from './vrccNotificationFilters';
import { stackVrccNotifications } from './vrccNotificationStacks';

export type NotificationDrawerHandlers = NotificationRowActionHandlers & {
    onDeleteNotification(notification: NotificationRow): void | Promise<void>;
    onJoinQueueReady(notification: NotificationRow): void | Promise<void>;
};

type NotificationDrawerListProps = {
    canInviteFromCurrentLocation: boolean;
    categories: NotificationCategories;
    currentUserId?: string;
    handlers: NotificationDrawerHandlers;
    onNavigateToTable(): void;
};

const GROUP_LABEL_KEYS: Record<NotificationLifecycleBucket, string> = {
    action: 'side_panel.notification_center.group_action_history',
    activity: 'side_panel.notification_center.group_activity',
    system: 'side_panel.notification_center.group_system'
};

/**
 * 离底部还有多远就开始读下一页。
 *
 * 160px 大约是一屏的提示距离：滚到底之前就已经在读了，玩家看不到等待。
 */
const HISTORY_ROOT_MARGIN = '160px';
const EMPTY_VRCC_ROWS: NotificationRow[] = [];
const EMPTY_GROUPS: NotificationDrawerGroups = {
    action: [],
    activity: [],
    system: []
};

function notificationBuckets(
    value: NotificationCategories
): NotificationBucket[] {
    return Object.values(value);
}

export function NotificationDrawerList({
    categories,
    currentUserId,
    canInviteFromCurrentLocation,
    handlers,
    onNavigateToTable
}: NotificationDrawerListProps) {
    const { t } = useTranslation();
    const stableHandlers = useStableCommands(handlers);
    const scrollRef = useRef<HTMLDivElement>(null);
    const sentinelRef = useRef<HTMLDivElement>(null);
    const [scrollbarGutter, setScrollbarGutter] = useState(0);
    // 来源与工具栏共用滚动区的内容宽度，实际测量槽位而非写死滚动条像素。
    useLayoutEffect(() => {
        const root = scrollRef.current;
        if (!root) return;
        const measure = () =>
            setScrollbarGutter(
                Math.max(0, root.offsetWidth - root.clientWidth)
            );
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(root);
        return () => observer.disconnect();
    }, []);
    // 来源由 store 受控：页面入口可在抽屉挂载前或已打开时选择星遇。
    const source = useVrcNotificationStore((state) => state.centerSource);
    const setSource = useVrcNotificationStore((state) => state.setCenterSource);
    const [vrccFilter, setVrccFilter] = useState<VrccNotificationFilter>('all');
    const [vrccQuery, setVrccQuery] = useState('');
    function changeVrccQuery(query: string) {
        setVrccQuery(query);
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    function changeVrccFilter(filter: VrccNotificationFilter) {
        setVrccFilter(filter);
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    const unseenCount = useVrcNotificationStore((state) => state.unseenCount);
    const rows = useVrcNotificationStore((state) => state.rows);
    const isCenterOpen = useVrcNotificationStore((state) => state.isCenterOpen);
    // One account-wide read supplies both source counts; stop during close animation.
    // Toolbar/page changes are not inputs.
    const diagnostics = useNotificationDiagnostics(
        currentUserId,
        Boolean(currentUserId) && isCenterOpen,
        rows
    );
    const vrccUnseenCount = useVrcNotificationStore(
        (state) => state.vrccUnseenCount
    );
    const vrchatHistory = useVrchatNotificationHistory(
        currentUserId,
        source === 'vrchat',
        rows
    );
    const pending = usePendingNotifications(currentUserId, source === 'vrchat');
    const pendingIds = useMemo(
        () => new Set(pending.rows.map((row) => row.id)),
        [pending.rows]
    );
    const pendingEntries = useMemo(
        () =>
            pending.rows.map((notification) => ({
                notification,
                isUnseen: isUnseenNotification(notification)
            })),
        [pending.rows]
    );
    const pendingSection = useMemo(
        () =>
            currentUserId &&
            source === 'vrchat' &&
            (pending.status !== 'ready' ||
                pending.totalCount > 0 ||
                pendingEntries.length > 0)
                ? { rows: pendingEntries, totalCount: pending.totalCount }
                : undefined,
        [
            currentUserId,
            source,
            pendingEntries,
            pending.totalCount,
            pending.status
        ]
    );
    const groups = useMemo(() => {
        const entries: NotificationDrawerEntry[] = currentUserId
            ? [
                  ...new Map(
                      vrchatHistory.rows.map((row) => [row.id, row])
                  ).values()
              ]
                  .filter(
                      (row) =>
                          !isVrccNotification(row) && !pendingIds.has(row.id)
                  )
                  .map((notification) => ({
                      notification,
                      isUnseen: isUnseenNotification(notification)
                  }))
            : notificationBuckets(categories).flatMap((bucket) => [
                  ...bucket.unseen.map((notification) => ({
                      notification,
                      isUnseen: true
                  })),
                  ...bucket.recent.map((notification) => ({
                      notification,
                      isUnseen: false
                  }))
              ]);
        return groupDrawerEntries(entries);
    }, [categories, currentUserId, vrchatHistory.rows, pendingIds]);
    const hasAny = NOTIFICATION_LIFECYCLE_ORDER.some(
        (bucket) => groups[bucket].length > 0
    );
    const historyStatus = currentUserId
        ? vrchatHistory.status === 'ready'
            ? vrchatHistory.done
                ? 'done'
                : 'idle'
            : vrchatHistory.status
        : 'done';
    const virtualVrchat = useVirtualVrchatNotificationRows(
        source === 'vrchat' ? groups : EMPTY_GROUPS,
        JSON.stringify([source, currentUserId]),
        pendingSection
    );
    // 有账号时只渲染独立历史窗口，不能把 store 全量数据合回有界页缓存。
    // 无账号时保留本地展示 fallback。
    const vrccRows = useMemo(
        () => rows.filter((row) => isVrccNotification(row)),
        [rows]
    );
    const vrccHistory = useVrccNotificationHistory(
        currentUserId,
        source === 'vrcc',
        rows,
        vrccQuery
    );
    const displayedVrccRows = currentUserId
        ? vrccHistory.rows
        : vrccQuery
          ? EMPTY_VRCC_ROWS
          : vrccRows;
    const filteredVrccRows = useMemo(
        () =>
            displayedVrccRows.filter((row) =>
                matchesVrccNotificationFilter(row, vrccFilter)
            ),
        [displayedVrccRows, vrccFilter]
    );
    const nowMs = useMinuteNowMs();
    const vrccDateSections = useMemo(
        () =>
            sectionVrccNotifications(filteredVrccRows, nowMs).map(
                (section) => ({
                    ...section,
                    stacks: stackVrccNotifications(section.rows)
                })
            ),
        [filteredVrccRows, nowMs]
    );
    const virtualVrcc = useVirtualVrccNotificationRows(
        source === 'vrcc' ? vrccDateSections : [],
        JSON.stringify([source, currentUserId, vrccFilter, vrccQuery])
    );
    const { viewportRef } = virtualVrcc;
    const { viewportRef: vrchatViewportRef } = virtualVrchat;
    const mergedScrollRef = useCallback(
        (node: HTMLDivElement | null) => {
            scrollRef.current = node;
            viewportRef(node);
            vrchatViewportRef(node);
        },
        [viewportRef, vrchatViewportRef]
    );
    // 两个数字各算各的：总数里含站外提醒，VRChat 那一段要把它减掉。
    const sourceOptions = useMemo(
        () => [
            {
                key: 'vrchat' as const,
                label: 'VRChat',
                count: Math.max(0, unseenCount - vrccUnseenCount)
            },
            {
                key: 'vrcc' as const,
                label: t('vrcc.title'),
                count: vrccUnseenCount
            }
        ],
        [t, unseenCount, vrccUnseenCount]
    );

    // IO initial callbacks can remain visible after folded/empty pages: cap
    // automatic requests per deliberate scroll gesture, retain manual recovery.
    const automaticVrchatPages = useRef(0);
    useEffect(() => {
        automaticVrchatPages.current = 0;
        const root = scrollRef.current;
        if (!root) return;
        const resume = () => {
            automaticVrchatPages.current = 0;
        };
        root.addEventListener('wheel', resume, { passive: true });
        root.addEventListener('touchmove', resume, { passive: true });
        root.addEventListener('keydown', resume);
        return () => {
            root.removeEventListener('wheel', resume);
            root.removeEventListener('touchmove', resume);
            root.removeEventListener('keydown', resume);
        };
    }, [source, currentUserId]);
    const loadVrchatOlder = vrchatHistory.loadOlder;
    const vrchatOldestId = vrchatHistory.rawOldestId;
    useEffect(() => {
        const sentinel = sentinelRef.current;
        const root = scrollRef.current;
        if (
            source !== 'vrchat' ||
            !currentUserId ||
            historyStatus !== 'idle' ||
            !sentinel ||
            !root ||
            typeof IntersectionObserver === 'undefined'
        )
            return;
        const observer = new IntersectionObserver(
            (entries) => {
                if (
                    !entries.some((entry) => entry.isIntersecting) ||
                    automaticVrchatPages.current >= 5
                )
                    return;
                automaticVrchatPages.current += 1;
                void loadVrchatOlder();
            },
            { root, rootMargin: HISTORY_ROOT_MARGIN }
        );
        observer.observe(sentinel);
        return () => observer.disconnect();
    }, [currentUserId, historyStatus, loadVrchatOlder, source, vrchatOldestId]);

    const vrccSentinelRef = useRef<HTMLDivElement>(null);
    // Allow at most five older-page requests after the hook's initial page,
    // even with sparse matches. Reattachment/layout scrolling cannot reset it.
    const automaticVrccPages = useRef(0);
    const [vrccScrollActivation, setVrccScrollActivation] = useState(0);
    useEffect(() => {
        automaticVrccPages.current = 0;
        const root = scrollRef.current;
        if (!root || source !== 'vrcc') return;
        let scrollTop = root.scrollTop;
        let userScrollPending = false;
        const arm = () => {
            userScrollPending = true;
        };
        const armKeyboard = (event: KeyboardEvent) => {
            if (
                event.target instanceof Element &&
                event.target.closest('input, textarea, [contenteditable]')
            )
                return;
            if (
                [
                    'ArrowDown',
                    'ArrowUp',
                    'PageDown',
                    'PageUp',
                    'Home',
                    'End',
                    ' '
                ].includes(event.key)
            )
                arm();
        };
        const armScrollbar = (event: PointerEvent) => {
            // Row clicks/expansion can move the layout but are not scroll intent.
            if (event.target === root) arm();
        };
        const resume = () => {
            const moved = root.scrollTop !== scrollTop;
            scrollTop = root.scrollTop;
            if (!moved || !userScrollPending) return;
            userScrollPending = false;
            automaticVrccPages.current = 0;
            // Reobserve an already-visible sentinel after actual user scrolling.
            setVrccScrollActivation((value) => value + 1);
        };
        root.addEventListener('wheel', arm, { passive: true });
        root.addEventListener('touchmove', arm, { passive: true });
        root.addEventListener('keydown', armKeyboard);
        root.addEventListener('pointerdown', armScrollbar);
        root.addEventListener('scroll', resume, { passive: true });
        return () => {
            root.removeEventListener('wheel', arm);
            root.removeEventListener('touchmove', arm);
            root.removeEventListener('keydown', armKeyboard);
            root.removeEventListener('pointerdown', armScrollbar);
            root.removeEventListener('scroll', resume);
        };
    }, [currentUserId, vrccFilter, vrccQuery, source]);
    const {
        status: vrccHistoryStatus,
        done: vrccHistoryDone,
        loadOlder: loadVrccOlder
    } = vrccHistory;
    useEffect(() => {
        const sentinel = vrccSentinelRef.current;
        const root = scrollRef.current;
        if (
            source !== 'vrcc' ||
            !currentUserId ||
            !sentinel ||
            !root ||
            vrccHistoryStatus !== 'ready' ||
            vrccHistoryDone ||
            typeof IntersectionObserver === 'undefined'
        )
            return;
        const observer = new IntersectionObserver(
            (entries) => {
                if (
                    !entries.some((entry) => entry.isIntersecting) ||
                    automaticVrccPages.current >= 5
                )
                    return;
                automaticVrccPages.current += 1;
                void loadVrccOlder();
            },
            { root, rootMargin: HISTORY_ROOT_MARGIN }
        );
        observer.observe(sentinel);
        return () => observer.disconnect();
    }, [
        source,
        vrccQuery,
        currentUserId,
        vrccHistoryStatus,
        vrccHistoryDone,
        loadVrccOlder,
        displayedVrccRows,
        vrccScrollActivation
    ]);

    const renderVrccRow = useCallback(
        (row: NotificationRow) => (
            <NotificationDrawerRow
                key={`vrcc:${row.id}`}
                notification={row}
                isUnseen={isUnseenNotification(row)}
                currentUserId={currentUserId}
                canInviteFromCurrentLocation={canInviteFromCurrentLocation}
                handlers={stableHandlers}
            />
        ),
        [currentUserId, canInviteFromCurrentLocation, stableHandlers]
    );

    function renderRow(
        bucket: NotificationLifecycleBucket,
        entry: NotificationDrawerEntry,
        nested = false
    ) {
        return (
            <NotificationDrawerRow
                key={`${bucket}:${entry.notification.id}`}
                notification={entry.notification}
                isUnseen={entry.isUnseen}
                nested={nested}
                currentUserId={currentUserId}
                canInviteFromCurrentLocation={canInviteFromCurrentLocation}
                handlers={stableHandlers}
            />
        );
    }

    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div className="shrink-0" style={{ paddingRight: scrollbarGutter }}>
                <div
                    className="px-4 pt-2"
                    data-tour="notification-center-source"
                >
                    <NotificationSourceCapsule
                        value={source}
                        options={sourceOptions}
                        onChange={setSource}
                        label={t(
                            'side_panel.notification_center.source_filter'
                        )}
                        className="w-full"
                    />
                </div>
                {source === 'vrcc' ? (
                    <VrccNotificationFilterCapsule
                        value={vrccFilter}
                        onChange={changeVrccFilter}
                        query={vrccQuery}
                        onQueryChange={changeVrccQuery}
                    />
                ) : null}
                {currentUserId && isCenterOpen ? (
                    <div className="mx-4 my-2" data-notification-diagnostics>
                        <NotificationDiagnosticsWarning
                            source={source}
                            diagnostics={diagnostics}
                            labels={{
                                anomalyWarning: (count) =>
                                    t(
                                        'side_panel.notification_center.storage_anomaly_warning',
                                        { count }
                                    ),
                                notRefreshed: t(
                                    'side_panel.notification_center.storage_diagnostics_not_refreshed'
                                ),
                                retry: t(
                                    'side_panel.notification_center.storage_diagnostics_retry'
                                )
                            }}
                        />
                    </div>
                ) : null}
                {source === 'vrcc' &&
                currentUserId &&
                (vrccHistory.hasNewer || vrccHistory.hasNewLatest) ? (
                    <div className="flex items-center justify-center gap-3 px-4 py-2 text-xs">
                        {vrccHistory.hasNewer ? (
                            <button
                                type="button"
                                disabled={vrccHistoryStatus === 'loading'}
                                onClick={() => void vrccHistory.loadNewer()}
                            >
                                {t('table.pagination.previous')}
                            </button>
                        ) : null}
                        <button
                            type="button"
                            disabled={vrccHistoryStatus === 'loading'}
                            onClick={() => {
                                virtualVrcc.scrollToStart();
                                void vrccHistory.reloadLatest();
                            }}
                        >
                            {t('view.friend_log.latest')}
                        </button>
                    </div>
                ) : null}
            </div>
            <div
                ref={mergedScrollRef}
                data-notification-scroll-viewport
                style={{ scrollbarGutter: 'stable' }}
                className="min-h-0 flex-1 overflow-y-auto py-2"
            >
                {source === 'vrcc' ? (
                    <>
                        {filteredVrccRows.length ? (
                            <VirtualVrccNotificationList
                                virtual={virtualVrcc}
                                renderDate={(section) => (
                                    <h3
                                        className="text-muted-foreground border-border/40 sticky top-0 z-10 mx-4 my-1 rounded-lg border px-3 py-1.5 text-xs font-medium"
                                        style={{
                                            backgroundColor:
                                                'color-mix(in srgb, var(--foreground) 6%, var(--background))'
                                        }}
                                    >
                                        {section.label === 'date'
                                            ? formatDateFilter(
                                                  section.timestamp,
                                                  'date'
                                              )
                                            : section.label === 'unknown'
                                              ? '-'
                                              : t(
                                                    `view.notification.feed.${section.label}`
                                                )}
                                    </h3>
                                )}
                                renderRow={renderVrccRow}
                            />
                        ) : !currentUserId ||
                          (vrccHistoryStatus === 'ready' && vrccHistoryDone) ? (
                            <div className="text-muted-foreground flex items-center justify-center p-8 text-center text-sm">
                                {t(
                                    vrccQuery
                                        ? 'side_panel.notification_center.vrcc_filter.search_empty'
                                        : vrccFilter === 'all'
                                          ? 'vrcc.notifications.empty'
                                          : 'side_panel.notification_center.vrcc_filter.empty'
                                )}
                            </div>
                        ) : null}
                        {currentUserId ? (
                            <>
                                <div ref={vrccSentinelRef} aria-hidden="true" />
                                {!vrccHistoryDone &&
                                vrccHistoryStatus === 'ready' ? (
                                    <button
                                        type="button"
                                        className="text-muted-foreground w-full p-3 text-xs"
                                        onClick={() => {
                                            automaticVrccPages.current = 1;
                                            void loadVrccOlder();
                                        }}
                                    >
                                        {t(
                                            'side_panel.notification_center.loading_older'
                                        )}
                                    </button>
                                ) : null}
                                {vrccHistoryStatus === 'loading' ? (
                                    <div
                                        role="status"
                                        className="text-muted-foreground p-3 text-center text-xs"
                                    >
                                        {t(
                                            vrccQuery
                                                ? 'side_panel.notification_center.vrcc_filter.searching'
                                                : 'side_panel.notification_center.loading_older'
                                        )}
                                    </div>
                                ) : null}
                                {vrccHistoryStatus === 'error' ? (
                                    <button
                                        type="button"
                                        className="text-muted-foreground w-full p-3 text-xs"
                                        onClick={vrccHistory.retry}
                                    >
                                        {t(
                                            vrccQuery
                                                ? 'side_panel.notification_center.vrcc_filter.search_error'
                                                : 'view.friend_log.load_older_failed'
                                        )}{' '}
                                        · {t('common.actions.refresh')}
                                    </button>
                                ) : null}
                                {vrccHistoryDone ? (
                                    <div className="text-muted-foreground p-3 text-center text-xs">
                                        {t(
                                            'side_panel.notification_center.no_more_history'
                                        )}
                                    </div>
                                ) : null}
                            </>
                        ) : null}
                    </>
                ) : (
                    <>
                        {hasAny || pendingSection ? (
                            <VirtualVrchatNotificationList
                                virtual={virtualVrchat}
                                renderRow={renderRow}
                                renderPendingControls={() => (
                                    <div
                                        className="text-muted-foreground flex items-center justify-center gap-3 px-4 py-2 text-xs"
                                        data-pending-controls
                                    >
                                        {pending.hasNewer ? (
                                            <button
                                                type="button"
                                                disabled={
                                                    pending.status === 'loading'
                                                }
                                                onClick={() =>
                                                    void pending.loadNewer()
                                                }
                                            >
                                                {t('table.pagination.previous')}
                                            </button>
                                        ) : null}
                                        {pending.hasNewer ||
                                        pending.hasNewLatest ? (
                                            <button
                                                type="button"
                                                data-pending-latest={
                                                    pending.hasNewLatest
                                                        ? 'new'
                                                        : 'available'
                                                }
                                                disabled={
                                                    pending.status === 'loading'
                                                }
                                                onClick={() => {
                                                    virtualVrchat.scrollToStart();
                                                    void pending.reloadLatest();
                                                }}
                                            >
                                                {pending.hasNewLatest
                                                    ? '• '
                                                    : ''}
                                                {t('view.friend_log.latest')}
                                            </button>
                                        ) : null}
                                        {pending.status === 'loading' ? (
                                            <span role="status">
                                                {t(
                                                    'side_panel.notification_center.loading_older'
                                                )}
                                            </span>
                                        ) : pending.status === 'error' ? (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void pending.retry()
                                                }
                                            >
                                                {t(
                                                    'view.friend_log.load_older_failed'
                                                )}{' '}
                                                · {t('common.actions.refresh')}
                                            </button>
                                        ) : pending.hasMore ? (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void pending.loadOlder()
                                                }
                                            >
                                                {t(
                                                    'side_panel.notification_center.loading_older'
                                                )}
                                            </button>
                                        ) : (
                                            <span>
                                                {t(
                                                    'side_panel.notification_center.no_more_history'
                                                )}
                                            </span>
                                        )}
                                    </div>
                                )}
                                renderHeader={(bucket, count, isPending) => (
                                    <div
                                        data-pending-total={
                                            isPending ? count : undefined
                                        }
                                        className="text-muted-foreground flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium"
                                    >
                                        <span>
                                            {t(
                                                isPending
                                                    ? 'side_panel.notification_center.group_pending'
                                                    : GROUP_LABEL_KEYS[bucket]
                                            )}
                                        </span>
                                        <span>({count})</span>
                                    </div>
                                )}
                            />
                        ) : !currentUserId ||
                          (vrchatHistory.status === 'ready' &&
                              vrchatHistory.done &&
                              pending.status === 'ready') ? (
                            <div className="text-muted-foreground flex items-center justify-center p-8 text-sm">
                                {t(
                                    'side_panel.notification_center.no_new_notifications'
                                )}
                            </div>
                        ) : null}
                        {currentUserId &&
                        (vrchatHistory.hasNewer ||
                            vrchatHistory.hasNewLatest) ? (
                            <div className="flex items-center justify-center gap-3 px-4 py-2 text-xs">
                                {vrchatHistory.hasNewer ? (
                                    <button
                                        type="button"
                                        disabled={historyStatus === 'loading'}
                                        onClick={() =>
                                            void vrchatHistory.loadNewer()
                                        }
                                    >
                                        {t('table.pagination.previous')}
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    disabled={historyStatus === 'loading'}
                                    onClick={() => {
                                        virtualVrchat.scrollToStart();
                                        automaticVrchatPages.current = 0;
                                        void vrchatHistory.reloadLatest();
                                    }}
                                >
                                    {t('view.friend_log.latest')}
                                </button>
                            </div>
                        ) : null}
                        {currentUserId && historyStatus === 'idle' ? (
                            <button
                                type="button"
                                className="text-muted-foreground w-full p-3 text-xs"
                                onClick={() => {
                                    automaticVrchatPages.current = 0;
                                    void loadVrchatOlder();
                                }}
                            >
                                {t(
                                    'side_panel.notification_center.loading_older'
                                )}
                            </button>
                        ) : null}
                        {historyStatus === 'error' ? (
                            <button
                                type="button"
                                className="text-muted-foreground w-full p-3 text-xs"
                                onClick={vrchatHistory.retry}
                            >
                                {t('view.friend_log.load_older_failed')} ·{' '}
                                {t('common.actions.refresh')}
                            </button>
                        ) : null}
                        <div ref={sentinelRef} aria-hidden="true" />
                        {historyStatus === 'loading' ? (
                            <div className="text-muted-foreground flex items-center justify-center gap-2 px-4 py-3 text-xs">
                                <Spinner data-icon="inline-start" />
                                {t(
                                    'side_panel.notification_center.loading_older'
                                )}
                            </div>
                        ) : null}
                        {historyStatus === 'done' && hasAny ? (
                            <div className="text-muted-foreground px-4 pt-3 text-center text-xs">
                                {t(
                                    'side_panel.notification_center.no_more_history'
                                )}
                            </div>
                        ) : null}
                        <button
                            type="button"
                            className="text-muted-foreground hover:text-foreground flex w-full items-center justify-center gap-1 px-4 py-3 text-xs font-medium transition-colors hover:bg-(--state-hover-surface)"
                            onClick={onNavigateToTable}
                        >
                            {t('side_panel.notification_center.view_more')}
                            <ChevronRightIcon className="size-3.5" />
                        </button>
                    </>
                )}
            </div>
        </div>
    );
}
