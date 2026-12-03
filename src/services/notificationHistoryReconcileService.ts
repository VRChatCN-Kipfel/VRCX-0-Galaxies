import {
    captureNotificationScope,
    type NotificationOperationScope
} from '@/services/vrcNotificationService';

type Reconcile = { scope: NotificationOperationScope; source: 'vrcc' };
const listeners = new Set<(event: Reconcile) => void>();
export function subscribeNotificationHistoryReconcile(
    listener: (event: Reconcile) => void
) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
/** 远端批量已读没有完整ID列表。成功后仅请求当前有界窗口重读持久状态。 */
export function reconcileVrccNotificationHistory(
    scope: NotificationOperationScope
) {
    const current = captureNotificationScope();
    if (
        !current ||
        current.currentUserId !== scope.currentUserId ||
        current.currentUserEndpoint !== scope.currentUserEndpoint ||
        current.generation !== scope.generation
    )
        return;
    for (const listener of listeners) listener({ source: 'vrcc', scope });
}
