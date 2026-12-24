// SPDX-License-Identifier: MPL-2.0

import { useEffect } from 'react';

import { tauriClient } from '@/platform/tauri/client';
import {
    VRCC_CONNECTION_CHANGED_EVENT,
    VRCC_NOTICES_CHANGED_EVENT
} from '@/shared/constants/vrccEvents';
import { useRuntimeStore } from '@/state/runtimeStore';

import { refreshVrccUnreadBadge } from './vrccUnreadBadge';

/**
 * 常驻维护侧边栏那个星遇角标。
 *
 * ## 它补的洞
 *
 * 角标数字原先只有 `useVrccController` 会写，而那个 hook 只在星遇同频页面
 * 挂载时跑。页面关着的时候后台轮询照跑、`me/unread` 照问，但数字推不到侧边栏
 * ——玩家切到别的页面干活时来了提醒，角标不动，进页面才跳一下。
 *
 * ## 数据从哪来
 *
 * 只订阅后端**已经存在**的两个事件，不发请求、不新增轮询：
 *
 * - `vrccNoticesChanged`：这一轮有新提醒或未读数变了（后台发现提醒时必发）；
 * - `vrccConnectionChanged`：令牌被判失效、本地已清掉。
 *
 * 读数走 `appVrccUnread(false)`，即后台刚留下的缓存，**不花额度**。详见
 * [`refreshVrccUnreadBadge`]。
 *
 * ## 为什么顺手做「换账号清零」
 *
 * 角标是「这个账号有几件事没看」，换号后留着上一个人的数字是错的，而原先
 * 只有页面挂载/卸载才会清。这里挂在 `currentUserId` 上，登录、登出、换号都
 * 会重算一次——顺带也覆盖了「启动时后端已经恢复连接」的情况。
 *
 * ## 页面卸载时不再清数字
 *
 * `useVrccController` 早先卸载时 `reset()`：那时角标只有页面会写，切走之后
 * 数字停在原地没有意义。现在这里常驻维护它，切走页面正好是它该继续工作的
 * 时候——清一次会让角标在下一次事件之前凭空消失，而「离开页面之后来提醒」
 * 正是本组件要覆盖的那个场景。断开连接仍由页面那条 effect 推 0。
 */
export function VrccUnreadBadgeHost(): null {
    const currentUserId = useRuntimeStore((state) => state.auth.currentUserId);

    useEffect(() => {
        if (!currentUserId) {
            return;
        }
        void refreshVrccUnreadBadge();
    }, [currentUserId]);

    useEffect(() => {
        const unsubscribers: Array<() => void> = [];
        let disposed = false;
        const refresh = () => {
            void refreshVrccUnreadBadge();
        };
        for (const event of [
            VRCC_NOTICES_CHANGED_EVENT,
            VRCC_CONNECTION_CHANGED_EVENT
        ]) {
            tauriClient.events
                .subscribe(event, refresh)
                .then((off) => {
                    if (disposed) {
                        off();
                        return;
                    }
                    unsubscribers.push(off);
                })
                .catch((error: unknown) => {
                    // 订阅不上（例如不在桌面壳里）就只靠登录态那次重算，
                    // 角标退化成今天的行为，不该在启动阶段报错。
                    console.warn(
                        `[vrcc] badge could not subscribe to ${event}:`,
                        error
                    );
                });
        }
        return () => {
            disposed = true;
            for (const off of unsubscribers) off();
        };
    }, []);

    return null;
}
