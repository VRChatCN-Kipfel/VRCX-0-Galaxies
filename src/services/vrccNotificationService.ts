// SPDX-License-Identifier: MPL-2.0

import { commands } from '@/platform/tauri/bindings';
import { tauriClient } from '@/platform/tauri/client';
import { reconcileVrccNotificationHistory } from '@/services/notificationHistoryReconcileService';
import { openVrccTab, type VrccTabTarget } from '@/shared/utils/vrccNavigation';
import { useRuntimeStore } from '@/state/runtimeStore';
import {
    captureNotificationScope,
    useVrcNotificationStore
} from '@/state/vrcNotificationStore';

/**
 * 后端把提醒写进通知中心后发出的信号。
 *
 * 与 Rust 侧 `runtime-host-desktop::vrcc::VRCC_NOTICES_CHANGED_EVENT` 必须一致。
 * 事件本身不带正文（玩家内容不经手事件层），这里只当作「该重新读一次」。
 */
const VRCC_NOTICES_CHANGED_EVENT = 'vrccNoticesChanged';

/**
 * 提醒在统一通知中心的星遇来源打开；其他页签仍跳到星遇页面。
 * 跳页前收起浮层，避免抽屉盖住目标页面。
 */
export function openVrccNotificationCenter(
    tab: VrccTabTarget = 'notifications'
): void {
    const store = useVrcNotificationStore.getState();
    if (tab === 'notifications') {
        store.openCenter('vrcc');
        return;
    }
    store.setCenterOpen(false);
    openVrccTab(tab);
}

/**
 * 让通知中心跟着站外提醒一起走。
 *
 * 后端把提醒直接写进库里，通知中心却是另一条查询（`vrcNotificationStore`），
 * 两者之间没有连线：不补这一条，红点和条目都要等到别的刷新时机才出现。
 *
 * 只重读本地库，不顺便同步 VRChat 的提醒——这里变化的是我们自己的行，
 * 没必要为此多花一次远端请求。
 */
export async function bindVrccNotificationCenterEvents(): Promise<() => void> {
    return tauriClient.events.subscribe(VRCC_NOTICES_CHANGED_EVENT, () => {
        useVrcNotificationStore
            .getState()
            .loadForCurrentUser()
            .catch((error: unknown) => {
                console.warn(
                    '[vrcc] notification centre reload failed:',
                    error
                );
            });
    });
}

/**
 * 通知中心同步的前端节流间隔。
 *
 * 完整同步依次读取 recent（`Reads`）、notes（`MoreReads`）和 unread。
 * recent 与 notes 各计入对应的每日 1000 次额度，unread 使用独立的每日 1500 次额度。
 * 这是请求路径预算；缓存、限流、失败或换账号可能使某次同步不发送全部请求。
 * 抽屉触发的同步按账号节流五分钟，同账号的在途同步合并。
 * 手动刷新可跳过五分钟节流，但仍合并在途同步，并遵守后端接口限流。
 */
const NOTES_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const syncTimes = new Map<string, number>();
const pendingSync = new Map<string, Promise<void>>();
const remoteReadTasks = new Map<string, Promise<void>>();
function currentOwner(): string {
    return useRuntimeStore.getState().auth.currentUserId ?? '';
}

/**
 * 打开抽屉时把星遇的通知中心拉一次、写进本地表。
 *
 * 不接后台轮询：一天 1440 次的节奏会把 1000 次的额度吃穿。
 *
 * **先记时间再发请求**：失败也照样节流。否则一次网络故障会退化成「每开一次
 * 抽屉打一次」，正好是要避免的那种浪费。
 *
 * 没连上星遇时后端直接返回 0（它自己判连接状态），这里不必再问一遍。
 */
export async function syncVrccNotesIfDue(force = false): Promise<void> {
    const owner = currentOwner();
    if (!owner) return;
    const pending = pendingSync.get(owner);
    if (pending) return pending;
    const now = Date.now();
    if (!force && now - (syncTimes.get(owner) ?? 0) < NOTES_SYNC_INTERVAL_MS)
        return;
    syncTimes.set(owner, now);
    while (syncTimes.size > 8) syncTimes.delete(syncTimes.keys().next().value!);
    const task = (async () => {
        await commands.appVrccNotesSync();
        if (currentOwner() !== owner) return;
        await commands.appVrccUnread(true);
        if (currentOwner() === owner)
            await useVrcNotificationStore.getState().loadForCurrentUser();
    })();
    pendingSync.set(owner, task);
    try {
        await task;
    } finally {
        if (pendingSync.get(owner) === task) pendingSync.delete(owner);
    }
}

/** 明确同步recent的服务端已读游标；不是逐条notes已读接口。 */
export async function markVrccRecentRead(): Promise<void> {
    const owner = currentOwner();
    if (!owner) return;
    const pending = remoteReadTasks.get(owner);
    if (pending) return pending;
    const scope = captureNotificationScope();
    const task = (async () => {
        await commands.appVrccRecentNotifications(true);
        if (scope) reconcileVrccNotificationHistory(scope);
        if (currentOwner() !== owner) return;
        await commands.appVrccUnread(true);
        if (currentOwner() === owner)
            await useVrcNotificationStore.getState().loadForCurrentUser();
    })();
    remoteReadTasks.set(owner, task);
    try {
        await task;
    } finally {
        if (remoteReadTasks.get(owner) === task) remoteReadTasks.delete(owner);
    }
}
