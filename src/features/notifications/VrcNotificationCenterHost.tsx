import {
    BellIcon,
    CheckCheckIcon,
    HistoryIcon,
    MoreHorizontalIcon,
    RefreshCcwIcon,
    XIcon
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { InviteMessageDialog } from '@/components/dialogs/InviteMessageDialog';
import { invalidateGroupJoinRequestCount } from '@/components/hosts/tools-dialogs/group-moderation/useGroupJoinRequestCounts';
import { BoopReplyDialog } from '@/features/notifications/components/NotificationViewParts';
import { NotificationDrawerList } from '@/features/notifications/drawer/NotificationDrawerList';
import { NotificationActionPendingContext } from '@/features/notifications/notificationActionPending';
import type {
    NotificationDialogRequest,
    NotificationRow
} from '@/features/notifications/notificationPageTypes';
import { useNotificationActions } from '@/features/notifications/useNotificationActions';
import { useNotificationTypeLabel } from '@/features/notifications/useNotificationTypeLabel';
import { userFacingErrorMessage } from '@/lib/errorDisplay';
import { preserveAppTitleBarOnOpenChange } from '@/lib/overlayTitlebar';
import { cn } from '@/lib/utils';
import { openWorldDialog } from '@/services/dialogService';
import { markAllNotificationsSeenWithFeedback } from '@/services/notificationMarkAllSeenService';
import { recordToolOpen } from '@/services/telemetry/telemetryToolUsage';
import { toast } from '@/services/toastService';
import {
    markVrccRecentRead,
    syncVrccNotesIfDue
} from '@/services/vrccNotificationService';
import {
    refreshVrcNotificationsForCurrentUser,
    setVrcNotificationCenterOpen
} from '@/services/vrcNotificationService';
import { useShellStore } from '@/state/shellStore';
import {
    selectCanMarkAllSeenForSource,
    useVrcNotificationStore
} from '@/state/vrcNotificationStore';
import { Badge } from '@/ui/shadcn/badge';
import { Button } from '@/ui/shadcn/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuTrigger
} from '@/ui/shadcn/dropdown-menu';
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetHeader,
    SheetTitle
} from '@/ui/shadcn/sheet';
import { Spinner } from '@/ui/shadcn/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/shadcn/tooltip';

import { useFinishingProgress } from './useFinishingProgress';
import { useNotificationRuntime } from './useNotificationRuntime';

type InviteResponseSlotPayload = {
    imageData: string;
    notification: NotificationRow;
    row: {
        slot: number;
    };
};

export function VrcNotificationCenterHost() {
    const { t } = useTranslation();
    const notificationTypeLabel = useNotificationTypeLabel();
    const {
        canInviteFromCurrentLocation,
        currentInviteLocation,
        currentUserId,
        endpoint,
        isLocalUserVrcPlusSupporter
    } = useNotificationRuntime();
    const sidebarWindowMode = useShellStore(
        (state) => state.windowDisplayMode === 'sidebar'
    );
    const isCenterOpen = useVrcNotificationStore((state) => state.isCenterOpen);
    const centerSource = useVrcNotificationStore((state) => state.centerSource);
    const [vrccBusy, setVrccBusy] = useState(false);
    async function runVrccAction(action: () => Promise<void>) {
        setVrccBusy(true);
        try {
            await action();
        } catch (error) {
            toast.add({
                type: 'error',
                title: userFacingErrorMessage(
                    error,
                    t(
                        'host.vrc_notification_center.toast.failed_to_refresh_notifications'
                    )
                )
            });
        } finally {
            setVrccBusy(false);
        }
    }
    const categories = useVrcNotificationStore((state) => state.categories);
    const unseenCount = useVrcNotificationStore((state) => state.unseenCount);
    const canMarkAllSeen = useVrcNotificationStore((state) =>
        selectCanMarkAllSeenForSource(state, state.centerSource)
    );
    const markAllSeenDone = useVrcNotificationStore(
        (state) => state.markAllSeenProgress?.done ?? null
    );
    const markAllSeenTotal = useVrcNotificationStore(
        (state) => state.markAllSeenProgress?.total ?? 0
    );
    const isMarkingAllSeen = markAllSeenDone !== null;
    const markAllSeenBar = useFinishingProgress(
        markAllSeenDone,
        markAllSeenTotal
    );
    const markAllSeenLabel = isMarkingAllSeen
        ? t('side_panel.notification_center.marking_current_source_read')
        : t('side_panel.notification_center.mark_current_source_read');
    const loadStatus = useVrcNotificationStore((state) => state.loadStatus);
    const detail = useVrcNotificationStore((state) => state.detail);
    const [inviteResponseRequest, setInviteResponseRequest] =
        useState<NotificationDialogRequest>(null);
    const [boopReplyRequest, setBoopReplyRequest] =
        useState<NotificationRow | null>(null);
    const {
        acceptFriendRequest,
        acceptRequestInvite,
        deleteNotification,
        hideNotification,
        markSeen,
        pendingNotificationKeys,
        sendBoopReply,
        sendInviteResponseSlot,
        sendInviteResponseWithMessage,
        sendNotificationResponse
    } = useNotificationActions({
        canInviteFromCurrentLocation,
        currentInviteLocation,
        currentUserId: currentUserId ?? undefined,
        notificationTypeLabel,
        reload: refreshVrcNotificationsForCurrentUser,
        setBoopReplyRequest,
        setInviteResponseRequest
    });

    function markAllRead() {
        void markAllNotificationsSeenWithFeedback(
            t(
                'host.vrc_notification_center.toast.failed_to_mark_notifications_as_seen'
            ),
            centerSource
        );
    }

    /**
     * 抽屉一打开就把星遇的通知中心拉一次。
     *
     * 五分钟前端节流在 `syncVrccNotesIfDue` 里面，后端也已有接口限流。
     * 拉取 notes 和 unread 后重读本地通知表。手动刷新跳过前端节流，
     * 仍受后端限流约束。
     */
    useEffect(() => {
        if (!isCenterOpen) {
            return;
        }
        void syncVrccNotesIfDue().catch((error) =>
            console.warn('[vrcc] notification sync failed:', error)
        );
    }, [isCenterOpen]);

    function refresh() {
        if (centerSource === 'vrcc') {
            void runVrccAction(() => syncVrccNotesIfDue(true));
            return;
        }
        refreshVrcNotificationsForCurrentUser().catch((error: unknown) => {
            toast.add({
                type: 'error',
                title: userFacingErrorMessage(
                    error,
                    t(
                        'host.vrc_notification_center.toast.failed_to_refresh_notifications'
                    )
                )
            });
        });
    }

    function handleOpenChange(open: boolean) {
        if (!open) {
            setInviteResponseRequest(null);
            setBoopReplyRequest(null);
        }
        setVrcNotificationCenterOpen(open);
    }

    function joinQueueReady(notification: NotificationRow) {
        const location = String(notification?.location || '').trim();
        if (!location) {
            return;
        }
        openWorldDialog({
            worldId: location,
            title:
                notification?.worldName ||
                notification?.details?.worldName ||
                ''
        });
    }

    function openGroupModeration(groupId: string) {
        handleOpenChange(false);
        void invalidateGroupJoinRequestCount(groupId);
        recordToolOpen('group-moderation');
        window.location.hash = `#/tools/group-moderation/${groupId}`;
    }

    function navigateToTable() {
        handleOpenChange(false);
        window.location.hash = '#/notification?fromCenter=1';
    }

    return (
        <>
            <Sheet
                open={isCenterOpen}
                modal="trap-focus"
                onOpenChange={(open, eventDetails) => {
                    if (preserveAppTitleBarOnOpenChange(open, eventDetails)) {
                        return;
                    }
                    handleOpenChange(open);
                }}
            >
                <SheetContent
                    side="right"
                    variant="inset"
                    showCloseButton={false}
                    className={cn(
                        'flex w-full! flex-col gap-0 p-0 sm:max-w-[40rem]!',
                        sidebarWindowMode &&
                            'm-4 w-[calc(100%-(--spacing(8)))]! rounded-2xl border'
                    )}
                >
                    <SheetHeader className="relative border-b px-4 py-3">
                        <div className="flex items-center justify-between gap-3">
                            <SheetTitle className="flex items-center gap-2 text-base">
                                <BellIcon className="text-muted-foreground size-4" />
                                {t('side_panel.notification_center.title')}
                                {unseenCount ? (
                                    <Badge
                                        variant="default"
                                        className="h-5 min-w-5 justify-center px-1.5 tabular-nums"
                                    >
                                        {unseenCount}
                                    </Badge>
                                ) : null}
                            </SheetTitle>
                            <div className="flex items-center gap-0.5">
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={markAllSeenLabel}
                                    disabled={
                                        !canMarkAllSeen || isMarkingAllSeen
                                    }
                                    onClick={markAllRead}
                                    className="mr-1"
                                >
                                    {isMarkingAllSeen ? (
                                        <>
                                            <Spinner data-icon="inline-start" />
                                            <span className="tabular-nums">
                                                {markAllSeenDone} /{' '}
                                                {markAllSeenTotal}
                                            </span>
                                        </>
                                    ) : (
                                        <>
                                            <CheckCheckIcon data-icon="inline-start" />
                                            {markAllSeenLabel}
                                        </>
                                    )}
                                </Button>
                                <DropdownMenu>
                                    <Tooltip>
                                        <TooltipTrigger
                                            render={
                                                <DropdownMenuTrigger
                                                    render={
                                                        <Button
                                                            type="button"
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            aria-label={t(
                                                                'side_panel.notification_center.more_actions'
                                                            )}
                                                        >
                                                            {loadStatus ===
                                                            'running' ? (
                                                                <Spinner data-icon="inline-start" />
                                                            ) : (
                                                                <MoreHorizontalIcon data-icon="inline-start" />
                                                            )}
                                                        </Button>
                                                    }
                                                />
                                            }
                                        />
                                        <TooltipContent>
                                            {t(
                                                'side_panel.notification_center.more_actions'
                                            )}
                                        </TooltipContent>
                                    </Tooltip>
                                    <DropdownMenuContent
                                        align="end"
                                        className="w-48"
                                    >
                                        <DropdownMenuGroup>
                                            <DropdownMenuItem
                                                disabled={
                                                    loadStatus === 'running' ||
                                                    vrccBusy
                                                }
                                                onClick={refresh}
                                            >
                                                <RefreshCcwIcon data-icon="inline-start" />
                                                {t('common.actions.refresh')}
                                            </DropdownMenuItem>
                                            <DropdownMenuItem
                                                onClick={navigateToTable}
                                            >
                                                <HistoryIcon data-icon="inline-start" />
                                                {t(
                                                    'side_panel.notification_center.view_history'
                                                )}
                                            </DropdownMenuItem>
                                        </DropdownMenuGroup>
                                    </DropdownMenuContent>
                                </DropdownMenu>
                                <SheetClose
                                    render={
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon-sm"
                                            aria-label={t(
                                                'common.actions.close'
                                            )}
                                        />
                                    }
                                >
                                    <XIcon data-icon="inline-start" />
                                </SheetClose>
                            </div>
                        </div>
                        {detail ? (
                            <div className="text-muted-foreground flex flex-wrap items-center gap-x-1 text-xs">
                                <span>
                                    {userFacingErrorMessage(
                                        detail,
                                        t(
                                            'view.notifications.toast.failed_to_load_notifications'
                                        )
                                    )}
                                </span>
                                {loadStatus === 'error' ? (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        className="shrink-0"
                                        onClick={() => {
                                            refreshVrcNotificationsForCurrentUser().catch(
                                                () => {}
                                            );
                                        }}
                                    >
                                        {t('common.action.retry')}
                                    </Button>
                                ) : null}
                            </div>
                        ) : null}
                        {markAllSeenBar.isVisible ? (
                            <div
                                role="progressbar"
                                aria-label={markAllSeenLabel}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={Math.round(
                                    markAllSeenBar.percent
                                )}
                                className={cn(
                                    'bg-primary absolute -bottom-px left-0 h-0.5 transition-[width,opacity] duration-300',
                                    markAllSeenBar.isFinishing && 'opacity-0'
                                )}
                                style={{
                                    width: `${markAllSeenBar.percent}%`,
                                    transitionDelay: markAllSeenBar.isFinishing
                                        ? '0ms, 300ms'
                                        : undefined
                                }}
                            />
                        ) : null}
                    </SheetHeader>
                    <NotificationActionPendingContext
                        value={pendingNotificationKeys}
                    >
                        {centerSource === 'vrcc' ? (
                            <div className="flex shrink-0 items-center justify-end gap-2 px-4 py-1 text-xs">
                                <span className="text-muted-foreground">
                                    {t(
                                        'side_panel.notification_center.vrcc_remote_read_hint'
                                    )}
                                </span>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="xs"
                                    disabled={vrccBusy}
                                    onClick={() =>
                                        void runVrccAction(markVrccRecentRead)
                                    }
                                >
                                    {t(
                                        'side_panel.notification_center.vrcc_remote_read'
                                    )}
                                </Button>
                            </div>
                        ) : null}
                        <NotificationDrawerList
                            categories={categories}
                            currentUserId={currentUserId ?? undefined}
                            canInviteFromCurrentLocation={
                                canInviteFromCurrentLocation
                            }
                            handlers={{
                                onAcceptFriendRequest: acceptFriendRequest,
                                onAcceptRequestInvite: acceptRequestInvite,
                                onSendInviteResponseWithMessage:
                                    sendInviteResponseWithMessage,
                                onSendNotificationResponse:
                                    sendNotificationResponse,
                                onHideNotification: hideNotification,
                                onDeleteNotification: deleteNotification,
                                onMarkSeen: markSeen,
                                onOpenGroupModeration: openGroupModeration,
                                onJoinQueueReady: joinQueueReady
                            }}
                            onNavigateToTable={navigateToTable}
                        />
                    </NotificationActionPendingContext>
                </SheetContent>
            </Sheet>
            <InviteMessageDialog
                open={Boolean(inviteResponseRequest)}
                onOpenChange={(open: boolean) => {
                    if (!open) {
                        setInviteResponseRequest(null);
                    }
                }}
                currentUserId={currentUserId}
                endpoint={endpoint}
                messageType={inviteResponseRequest?.messageType || 'response'}
                targetLabel={String(
                    inviteResponseRequest?.notification?.senderUsername ||
                        inviteResponseRequest?.notification?.senderUserId ||
                        'this user'
                )}
                allowEdit
                allowImageUpload={false}
                onUse={(
                    payload: Omit<InviteResponseSlotPayload, 'notification'>
                ) => {
                    if (!inviteResponseRequest) {
                        return undefined;
                    }
                    return sendInviteResponseSlot({
                        ...payload,
                        notification: inviteResponseRequest.notification
                    });
                }}
            />
            <BoopReplyDialog
                request={boopReplyRequest}
                isLocalUserVrcPlusSupporter={isLocalUserVrcPlusSupporter}
                onOpenChange={(open: boolean) => {
                    if (!open) {
                        setBoopReplyRequest(null);
                    }
                }}
                onSend={sendBoopReply}
            />
        </>
    );
}
