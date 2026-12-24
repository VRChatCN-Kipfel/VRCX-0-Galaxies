// SPDX-License-Identifier: MPL-2.0

import { commands } from '@/platform/tauri/bindings';
import { useVrccUnreadStore } from '@/state/vrccUnreadStore';

import { countVrccUnread } from './vrccUnreadCount';

/**
 * 刷新侧边栏那个星遇角标。
 *
 * **数字来自后端缓存，不花额度**：后台轮询已经把 `me/unread` 问过，
 * `app__vrcc_unread(false)` 只读它留下的那一份，不发请求。
 *
 * ## 为什么需要它
 *
 * 原先只有 `useVrccController` 会写这个 store，而那个 hook 只在星遇同频页面
 * 挂载时跑。页面关着的时候，后台明明每分钟都在算未读数，侧边栏却停在旧数字
 * 上——玩家最容易碰到的正是这种情况：切到别的页面干活，来了三条提醒，角标
 * 纹丝不动，进页面才跳一下。
 *
 * ## 口径
 *
 * 和页面标题旁那个角标同一个函数（[`countVrccUnread`]），但**没有 `recent`
 * 兜底**：那份兜底要额外花一次 `Reads` 额度，而这里每分钟都可能被叫到。
 *
 * 因此 `me/unread` 不存在时**什么都不写**（旧服务器，1.13.0 之前）。写 0 会
 * 让侧边栏和页面标题显示两个不同的数字：页面那份含 `recent` 兜底，这个没有。
 * 那种机器上角标仍由页面维护，和今天的行为一致。
 */
export async function refreshVrccUnreadBadge(): Promise<void> {
    let connected = false;
    try {
        connected = (await commands.appVrccConnection())?.connected ?? false;
    } catch (error: unknown) {
        // 读不到连接就当作没连上：留着上一次的数字比不显示更容易误导。
        console.warn('[vrcc] connection unavailable for the badge:', error);
        useVrccUnreadStore.getState().reset();
        return;
    }
    if (!connected) {
        useVrccUnreadStore.getState().reset();
        return;
    }
    useVrccUnreadStore.getState().setConnected(true);
    let unread: Awaited<ReturnType<typeof commands.appVrccUnread>>;
    try {
        unread = await commands.appVrccUnread(false);
    } catch (error: unknown) {
        // 计数读不到不影响「已连接」，但也不要写一个猜出来的数。
        console.warn(
            '[vrcc] unread counters unavailable for the badge:',
            error
        );
        return;
    }
    if (!unread) {
        return;
    }
    useVrccUnreadStore.getState().setUnreadTotal(countVrccUnread(unread, null));
}
