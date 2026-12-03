// SPDX-License-Identifier: MPL-2.0

use std::sync::Arc;
use vrcx_0_composition::Result;

use super::DesktopRuntimeHostState;

impl DesktopRuntimeHostState {
    /// 玩家当前所在地图的 world ID（`wrld_…`），不在图里时为空串。
    ///
    /// 只给 world ID，不带房间实例号——星遇同频的地图接口要的是前者。
    /// 游戏没在跑时直接返回空：离线状态下的 `location` 可能是上一次的残留，
    /// 拿它去查会显示一张玩家其实不在的图。
    pub fn current_world_id(&self) -> String {
        if !self.is_game_running() {
            return String::new();
        }
        // 开着游戏隔离时不给，见 `DesktopRuntimeServices::vrcc_world_id`。
        self.desktop.services.vrcc_world_id()
    }

    /// 星遇同频运行时。
    pub fn vrcc(&self) -> &crate::vrcc::DesktopVrccRuntime {
        &self.vrcc
    }

    /// 直接把一条通知送到桌面通知渠道（Windows toast 等）。
    ///
    /// 给「数据源在自己的层里、没走 `RenderedNotification`」的调用方用，
    /// 目前是星遇同频：它的提醒来自 vrcc.cc，和 VRChat 的活动通知是两个数据
    /// 模型，塞不进 `NotificationDispatcher`，但应当共用同一个桌面出口。
    pub fn show_desktop_notification(
        &self,
        title: &str,
        body: Option<&str>,
        action: Option<&crate::notification::DesktopNotificationAction>,
    ) -> std::result::Result<(), String> {
        self.desktop
            .services
            .show_desktop_notification(title, body, action)
    }

    /// 启动星遇同频的后台轮询。
    ///
    /// 放在 Rust 侧而不是前端，因为窗口隐藏到托盘后 WebView 虽然还活着
    /// （`window.hide()` 不销毁 WebView），但 Chromium 会节流隐藏页面的定时器，
    /// 60 秒的轮询可能被拉长到几分钟——而"后台也能收到提醒"正是这个功能的
    /// 主要场景。
    ///
    /// 通知走宿主注入的 `DesktopNotifier`，Headless 下没人挂载它，
    /// `show()` 返回 Err，轮询只记日志不中断。
    ///
    /// 注意这里**不要求** notifier 已挂载：没有通知渠道时轮询照跑，
    /// 界面上的未读数与腕表摘要仍要靠它刷新，只是不弹系统通知。
    /// 把星遇同频的后台轮询**绑到 VRChat 登录状态**上。
    ///
    /// 以前是装配阶段起一次任务、一直跑，owner 靠闭包按轮次取。那样有两个问题：
    ///
    /// 1. 启动早期还没登录，owner 为 `None`，通知只能走「无 action」的降级
    ///    路径——而那条路径在 Windows 上会丢掉图标（插件调的是
    ///    `notify_rust::icon()`，Windows 上是空操作）。
    /// 2. 换账号时同一个任务继续跑，身份是模糊的。
    ///
    /// 现在：每次登录就绪起一个**属于该账号**的任务，并用一个 `AtomicBool`
    /// 让旧任务在下次醒来时自行退出。任务从创建起 owner 就是固定值。
    ///
    /// 顺带挂上「令牌失效」的事件钩子：那是装配阶段的一次性动作，而这里是唯一
    /// 一次拿到全局事件出口的地方，见
    /// [`crate::vrcc::DesktopVrccRuntime::install_session_expired_events`]。
    pub fn start_vrcc_background_poll<E>(&self, event_sink: Arc<E>)
    where
        E: vrcx_0_application_core::RuntimeEventSink + 'static,
    {
        self.vrcc
            .install_session_expired_events(Arc::clone(&event_sink));
        // 可达性探测不看登录态（`GET /status` 不要令牌），所以循环在这里就起，
        // 不挂在 `vrcc_poll::install` 那条「等登录就绪」的链路上 —— 登录页也要
        // 读这份结论。和 VRChat 那条的启动时机一致。
        self.vrcc
            .health()
            .start_loop(self.runtime.runtime_tasks().clone());
        crate::vrcc_poll::install(
            Arc::clone(&self.vrcc),
            self.desktop.services.notification_dispatcher(),
            self.runtime.runtime_tasks().clone(),
            self.runtime.desktop_assembly().auth_scope().clone(),
            event_sink,
        );
    }

    /// 星遇同频服务可达性的当前结论。纯内存读取，不发请求。
    pub fn vrcc_health_snapshot(&self) -> vrcx_0_application_core::VrccHealthSnapshot {
        self.vrcc.health().snapshot()
    }

    /// 立刻探一次星遇同频。并发调用共用同一次请求（应用层单飞）。
    pub async fn refresh_vrcc_health(&self) -> Result<vrcx_0_application_core::VrccHealthSnapshot> {
        Ok(self.vrcc.health().refresh().await?)
    }
}
