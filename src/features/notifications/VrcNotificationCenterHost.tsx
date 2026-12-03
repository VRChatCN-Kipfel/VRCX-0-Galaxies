import { BellIcon, CheckCheckIcon, RefreshCcwIcon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { InviteMessageDialog } from '@/components/dialogs/InviteMessageDialog';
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
     * 完整路径读取 recent（每日 1000 次）、notes（独立每日 1000 次）及 unread
     * （独立每日 1500 次），实际发送还受缓存、限流和错误影响。
     * 同步结束后重读本地通知表；手动刷新跳过前端节流，但不跳过后端限流。
     */
    useEffect(() => {
        if (!isCenterOpen) {
            return;
        }
        void syncVrccNotesIfDue().catch((error) =>
            console.warn('[vrcc] notification sync failed:', error)
        );
    }, [isCenterOpen]);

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
                                {isMarkingAllSeen ? (
                                    <span className="text-muted-foreground mr-1 text-xs tabular-nums">
                                        {markAllSeenDone} / {markAllSeenTotal}
                                    </span>
                                ) : null}
                                <Tooltip>
                                    <TooltipTrigger
                                        render={
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon-sm"
                                                aria-label={markAllSeenLabel}
                                                disabled={!canMarkAllSeen}
                                                onClick={markAllRead}
                                            >
                                                {isMarkingAllSeen ? (
                                                    <Spinner data-icon="inline-start" />
                                                ) : (
                                                    <CheckCheckIcon data-icon="inline-start" />
                                                )}
                                            </Button>
                                        }
                                    />
                                    <TooltipContent>
                                        {markAllSeenLabel}
                                    </TooltipContent>
                                </Tooltip>
                                <Tooltip>
                                    <TooltipTrigger
                                        render={
                                            <Button
                                                type="button"
                                                variant="ghost"
                                                size="icon-sm"
                                                aria-label={t(
                                                    'view.notification.refresh_tooltip'
                                                )}
                                                disabled={
                                                    loadStatus === 'running' ||
                                                    vrccBusy
                                                }
                                                onClick={() => {
                                                    if (
                                                        centerSource === 'vrcc'
                                                    ) {
                                                        void runVrccAction(() =>
                                                            syncVrccNotesIfDue(
                                                                true
                                                            )
                                                        );
                                                        return;
                                                    }
                                                    refreshVrcNotificationsForCurrentUser().catch(
                                                        (error: unknown) => {
                                                            toast.add({
                                                                type: 'error',
                                                                title: userFacingErrorMessage(
                                                                    error,
                                                                    t(
                                                                        'host.vrc_notification_center.toast.failed_to_refresh_notifications'
                                                                    )
                                                                )
                                                            });
                                                        }
                                                    );
                                                }}
                                            >
                                                {loadStatus === 'running' ? (
                                                    <Spinner data-icon="inline-start" />
                                                ) : (
                                                    <RefreshCcwIcon data-icon="inline-start" />
                                                )}
                                            </Button>
                                        }
                                    />
                                    <TooltipContent>
                                        {t('view.notification.refresh_tooltip')}
                                    </TooltipContent>
                                </Tooltip>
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
                            <div className="text-muted-foreground text-xs">
                                {userFacingErrorMessage(
                                    detail,
                                    t(
                                        'view.notifications.toast.failed_to_load_notifications'
                                    )
                                )}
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
