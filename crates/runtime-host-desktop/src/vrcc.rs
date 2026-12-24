// SPDX-License-Identifier: MPL-2.0

//! 星遇同频运行时：把应用层服务挂到桌面运行时上。

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::json;
use vrcx_0_application::vrcc::{
    classify_vrcc_error, StoredCredential, StoredPollPosition, VrccErrorKind, VrccFailure,
    VrccService, VrccTokenStore,
};
use vrcx_0_application_core::{ConfigStore, RuntimeAuthScopeObserver, RuntimeAuthScopeSnapshot};
use vrcx_0_contracts::vrcc::{
    scope_grants, VrccAnnouncements, VrccBoard, VrccBoardSort, VrccClubResponse, VrccClubs,
    VrccConnectionSnapshot, VrccCredentialState, VrccGuidanceState, VrccMapPage, VrccModelBoard,
    VrccModelDetail, VrccMyBoard, VrccMyBoardSort, VrccMyClubResponse, VrccMyClubs, VrccMyMap,
    VrccMyMapPage, VrccNotes, VrccRatedMaps, VrccRatingText, VrccRecentNotifications, VrccStatus,
    VrccStickers, VrccToday, VrccUnread, VrccUsageSnapshot, VrccVote, VrccVoteKind, VrccVoteResult,
    VrccWristSummary,
};
use vrcx_0_contracts::vrcc_notification_source::VRCC_NOTIFICATION_SOURCE;
use vrcx_0_outbound_adapters::LocalVrccTokenStore;
use vrcx_0_persistence::DatabaseService;
use vrcx_0_vrcc_client::{resolve_client_id, VrccError};

/// 把本地加密仓库适配成应用层端口。
///
/// 适配层只做类型转换：契约形状在 `application`，密文读写在 outbound-adapters。
struct TokenStoreAdapter {
    inner: LocalVrccTokenStore,
}

impl VrccTokenStore for TokenStoreAdapter {
    fn load(&self) -> vrcx_0_application_core::Result<Option<StoredCredential>> {
        let stored = self.inner.load()?;
        Ok(stored.map(|credential| StoredCredential {
            token: credential.token,
            star: credential.star,
            vrc_name: credential.vrc_name,
            scope: credential.scope,
            client_id: credential.client_id,
        }))
    }

    fn save(&self, credential: &StoredCredential) -> vrcx_0_application_core::Result<()> {
        self.inner
            .save(&vrcx_0_outbound_adapters::StoredVrccCredential {
                token: credential.token.clone(),
                star: credential.star,
                vrc_name: credential.vrc_name.clone(),
                scope: credential.scope.clone(),
                client_id: credential.client_id.clone(),
            })
    }

    fn clear(&self) -> vrcx_0_application_core::Result<()> {
        self.inner.clear()
    }

    fn load_state(&self) -> vrcx_0_application_core::Result<VrccCredentialState> {
        self.inner.load_outcome()
    }

    fn save_state(&self, state: VrccCredentialState) -> vrcx_0_application_core::Result<()> {
        self.inner.save_outcome(state)
    }

    fn load_guidance(&self) -> vrcx_0_application_core::Result<VrccGuidanceState> {
        self.inner.load_guidance()
    }

    fn save_guidance(&self, state: VrccGuidanceState) -> vrcx_0_application_core::Result<()> {
        self.inner.save_guidance(state)
    }

    fn load_poll_position(&self) -> vrcx_0_application_core::Result<Option<StoredPollPosition>> {
        let stored = self.inner.load_poll_position()?;
        Ok(stored.map(|position| StoredPollPosition {
            cursor: position.cursor,
            at_ms: position.at_ms,
        }))
    }

    fn save_poll_position(&self, cursor: i64, at_ms: i64) -> vrcx_0_application_core::Result<()> {
        self.inner
            .save_poll_position(vrcx_0_outbound_adapters::StoredPollPosition { cursor, at_ms })
    }
}

/// 登录账号一变，就按新账号重新恢复星遇同频的会话（见 [`VrccService::reload_account`]）。
///
/// 宿主在装配时把它挂到登录作用域上。作用域只存弱引用，`DesktopVrccRuntime`
/// 由宿主状态持有，所以订阅与宿主同寿。
impl RuntimeAuthScopeObserver for DesktopVrccRuntime {
    fn runtime_auth_scope_changed(&self, _snapshot: &RuntimeAuthScopeSnapshot) {
        self.service.reload_account();
    }
}

/// 星遇同频提醒或未读数发生变化时发给前端的事件名。
///
/// 只作为「该刷新了」的信号，不带正文——玩家内容没必要经手额外的事件层。
pub const VRCC_NOTICES_CHANGED_EVENT: &str = "vrccNoticesChanged";

/// 令牌被服务器判了失效（`404 gone`）、本地已经清掉时发给前端的事件名。
///
/// 前端收到后重读连接状态，显示「连接已失效，请重新连接」。不管是后台轮询还是
/// 前台命令撞上的失效都会发，钩子在装配阶段挂一次，见
/// [`DesktopVrccRuntime::install_session_expired_events`]。
pub const VRCC_CONNECTION_CHANGED_EVENT: &str = "vrccConnectionChanged";

/// 桌面侧的星遇同频运行时。
pub struct DesktopVrccRuntime {
    service: Arc<VrccService>,
    /// 服务可达性的常驻探测。
    ///
    /// 和 [`Self::service`] 共用**同一个** `VrccRemote`：那里面带着本地限流状态
    /// （`status` 有 30 秒最小间隔）。各造一个实例会变成两套限流器，手动刷新和
    /// 后台循环会同时把请求打出去。
    health: vrcx_0_application::vrcc::VrccHealthService,
    /// 通知中心那一行要落到当前账号的库表里，句柄与令牌存储共用同一个。
    ///
    /// 为什么只持句柄、不在这里查表：架构测试
    /// `desktop_runtime_host_reaches_infrastructure_only_through_listed_modules`
    /// 钉住「桌面宿主只能通过白名单模块碰 persistence」。
    /// `DatabaseService` 在白名单里（允许持有），而真正的 `notification_add_v2` /
    /// `notification_mark_seen_up_to` 落在 outbound-adapters 的 `vrcc_notices`——
    /// 本文件对 persistence 的 `notifications` 模块零引用。**别在这里补一次直查**：
    /// 那是绕过端口，扩白名单只是掩盖。
    db: Arc<DatabaseService>,
    /// 读当前登录账号。装配发生在登录之前，所以取闭包而不是固定 id。
    owner: Arc<dyn Fn() -> Option<vrcx_0_core::OwnerId> + Send + Sync>,
    /// 界面语言所在的配置。服务名要按它取官方译名，见 [`Self::service_name_for`]。
    ///
    /// 走 `ConfigStore` 端口而不是 persistence 的 `config::ConfigRepository`：上游
    /// 已经把「读配置」收成应用层端口，装配侧只给端口、不再给具体仓库
    /// （`composition` 的 `config()` 访问器已删除，只剩 `config_store()`）。
    config: Arc<dyn ConfigStore>,
}

impl DesktopVrccRuntime {
    /// 后台轮询的基准间隔。
    ///
    /// 官方建议按 `me/notifications` 返回的 `every`（通常 60 秒）问，最少隔
    /// 25 秒。这里取 60 秒和 `every` 里大的那个。
    ///
    /// 这个间隔**只约束提醒**（`me/notifications` 没有每天上限）。`me/unread`
    /// 有自己的额度与节奏，见 [`Self::UNREAD_REFRESH_EVERY`]。
    const BACKGROUND_POLL_BASE: Duration = Duration::from_secs(60);
    /// 抖动上限，避免所有客户端撞在同一秒（官方脚本也这样做）。
    const BACKGROUND_POLL_JITTER: Duration = Duration::from_secs(20);

    /// `me/unread` 自己的刷新间隔。
    ///
    /// 它有独立额度（每个授权每天 1500 次），不必跟着 60 秒的提醒节奏跑：
    ///
    /// - 60 秒一轮、一轮问一次，一天要 1200 次以上，占掉八成到九成六的额度；
    /// - 这份数字只喂两处——腕表摘要与星遇同频页的角标。页面在加载时会强制
    ///   问一次（`refreshUnread(true)`），所以后台这份延迟两分钟不影响玩家
    ///   看到的数字，只影响腕表的刷新粒度。
    ///
    /// 两分钟是界面文档给这个接口的建议上限：一天 720 次，剩下的余量留给页面
    /// 刷新和玩家操作。
    const UNREAD_REFRESH_EVERY: Duration = Duration::from_secs(120);

    /// 星遇企划图标在站点上的路径。
    ///
    /// 512×512：Windows toast 会把它缩到 48×48（随 DPI 放大），源图更大
    /// 降采样后更锐利。
    pub const NOTICE_ICON_PATH: &str = "/assets/match-icon-512.png";
    /// 图标缓存文件名，落在应用数据目录。
    const NOTICE_ICON_FILE: &str = "vrcc-notice-icon.png";

    /// 通知中心里那一行的 id 前缀。
    ///
    /// 行 id 的形态是 `<前缀><提醒编号>`，写库和回标已读都用同一个形态。
    /// 前缀让这些行和 VRChat 自己的提醒（`not_…`）在同一个 id 空间里不撞车。
    const NOTICE_ROW_ID_PREFIX: &str = VRCC_NOTIFICATION_SOURCE.id_prefixes.notice;
    /// 通知中心里由 `me/notes` 生成的那些行的 id 前缀。
    ///
    /// 形态 `vrcc_n_<noteId>`，两个要求同时满足：
    /// - 以 `vrcc_` 开头 —— 托盘按字面 ID 前缀排除；
    /// - `vrcc_n_` 之后是纯数字；提醒游标只匹配 `vrcc_` 后纯数字的行，
    ///   因而不会把 notes 的 `n_` 后缀 CAST 成 0 后误标。
    ///
    /// `n_` 让 notes 与提醒（`vrcc_<noticeId>`）落在两个互不相干的编号空间：
    /// 两个接口的编号各自从 1 开始，同前缀会互相吞行。
    const NOTE_ROW_ID_PREFIX: &str = VRCC_NOTIFICATION_SOURCE.id_prefixes.note;
    /// 点击这一行时跳到的位置。前端按 scheme 分派，见 `openNotificationLink`。
    const NOTICE_ROW_LINK: &str = "vrcc:notifications";
    /// 界面语言所在的配置键。
    ///
    /// 服务名（通知行的发送者、提醒缺标题时的兜底）都按它取官方译名，见
    /// [`Self::service_name_for`]。
    const APP_LANGUAGE_CONFIG_KEY: &str = "appLanguage";

    /// 构造运行时。
    ///
    /// `X-Client` 由 [`resolve_client_id`] 在**构建期**定死，这里不接受任何
    /// 覆盖入口：标识属于「这个二进制是哪个客户端」，不该由配置或命令行改写。
    ///
    /// `proxy_url` 必须传宿主应用的统一代理（`runtime_host().proxy_url()`）：
    /// 本机实测 `vrcc.cc` 直连 DNS 超时，不接代理时所有接口都会「暂时不可用」。
    ///
    /// `owner` 与令牌存储用的是同一个来源：通知中心那一行要写进当前账号的表，
    /// 标记已读也要按同一个账号找行。
    pub fn new(
        store: LocalVrccTokenStore,
        proxy_url: Option<&str>,
        owner: Arc<dyn Fn() -> Option<vrcx_0_core::OwnerId> + Send + Sync>,
        config: Arc<dyn ConfigStore>,
        event_bus: vrcx_0_application_core::RuntimeEventBus,
    ) -> Self {
        let db = Arc::clone(store.db());
        let port = Arc::new(TokenStoreAdapter { inner: store });
        let client_id = resolve_client_id();
        // 网络端口的实现放在 outbound-adapters：应用层不认识 `VrccSession`，
        // 这里只把它当作 `Arc<dyn VrccRemote>` 注入。
        let remote: Arc<dyn vrcx_0_application::vrcc::VrccRemote> =
            Arc::new(vrcx_0_outbound_adapters::VrccRemoteAdapter::new(
                client_id,
                proxy_url.map(str::to_string),
            ));
        // 健康探测和业务请求共用一个 remote，见字段注释。
        let health =
            vrcx_0_application::vrcc::VrccHealthService::new(Arc::clone(&remote), event_bus);
        Self {
            service: Arc::new(VrccService::new(port, remote)),
            health,
            db,
            owner,
            config,
        }
    }

    /// 服务可达性的常驻探测。命令层读它的快照，装配阶段起它的循环。
    pub fn health(&self) -> &vrcx_0_application::vrcc::VrccHealthService {
        &self.health
    }

    /// 令牌被判失效时告诉前端改显示。
    ///
    /// 挂在应用层 `settle` 的回调上，而不是只在后台轮询里发：前台命令撞上的失效
    /// （例如在世界详情里提交评分收到 `404 gone`）同样走 `settle`，已经打开的
    /// 世界、群组面板也要跟着换到「未连接」。
    ///
    /// **在装配阶段挂**，不挂在 [`Self::spawn_background_poll`] 里：那条任务要等
    /// 第一次「登录就绪」才起，而失效可能发生得更早——应用刚起来、还没登录
    /// VRChat 时，玩家已经连上星遇同频并提交过评分。那种情况下没有钩子，令牌被
    /// 清掉却没有任何事件，面板会一直拿着旧账号的键和权限。
    ///
    /// 重复调用只会覆盖上一个钩子；事件出口本来就是全局的，重挂没有副作用。
    pub fn install_session_expired_events<E>(&self, event_sink: Arc<E>)
    where
        E: vrcx_0_application_core::RuntimeEventSink + 'static,
    {
        let sink: Arc<dyn vrcx_0_application_core::RuntimeEventSink> = event_sink;
        self.service.on_session_expired(Arc::new(move || {
            sink.emit(VRCC_CONNECTION_CHANGED_EVENT, json!({}));
        }));
    }

    /// 服务名（官方译名）。
    ///
    /// 取自原生语言目录的 `vrcc.title`：中文「星遇同频」、繁体「星遇同頻」、
    /// 日文「ほしあい」，其余语言是英文官方名「Orbitune」。
    ///
    /// 这个字符串会**在写入时**落进通知中心那一行（玩家之后改语言，旧行不跟着
    /// 变），也用作提醒缺标题时的兜底。两处都不是渲染期再本地化的通道，所以只能
    /// 在这里定死。系统通知的标题走 `ActivityText::message`，那是渲染期取，不受
    /// 这里影响。
    fn service_name_for(config: &dyn ConfigStore) -> String {
        let language = config
            .get_string(Self::APP_LANGUAGE_CONFIG_KEY, "en")
            .unwrap_or_else(|_| "en".to_string());
        vrcx_0_i18n::text(&language, vrcx_0_i18n::OverlayMessageKey::VrccTitle)
    }

    /// 腕表摘要。纯内存读取，不发请求。
    pub fn wrist_summary(&self, world_id: Option<&str>) -> Option<VrccWristSummary> {
        self.service.wrist_summary(world_id)
    }

    pub fn connection(&self) -> VrccConnectionSnapshot {
        self.service.snapshot()
    }

    pub fn usage(&self) -> VrccUsageSnapshot {
        self.service.usage()
    }

    pub fn client_id(&self) -> String {
        self.service.client_id()
    }

    /// 首连引导讲到哪一步。
    pub fn guidance(&self) -> VrccGuidanceState {
        self.service.guidance_state()
    }

    /// 记下玩家对首连引导的表态。
    ///
    /// 失败往上抛而不是吞掉：玩家点了「稍后」却被静默丢弃，等于下次启动又问
    /// 一遍，而界面上当初反馈的是「已记下」。
    pub fn set_guidance(
        &self,
        state: VrccGuidanceState,
    ) -> Result<(), vrcx_0_application_core::Error> {
        self.service.set_guidance_state(state)
    }

    /// 地图榜：开放数据，不需要连接。
    pub async fn boards(&self, limit: u32, sort: VrccBoardSort) -> Result<VrccBoard, VrccFailure> {
        self.service
            .boards(limit, sort)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 模型榜：开放数据，不需要连接。旧服务器上没有这个接口时为 `None`。
    pub async fn models_board(
        &self,
        limit: u32,
        sort: VrccBoardSort,
    ) -> Result<Option<VrccModelBoard>, VrccFailure> {
        self.service
            .models_board(limit, sort)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 单个模型：开放数据，不需要连接。不在榜上时为 `None`。
    pub async fn model(&self, id: i64) -> Result<Option<VrccModelDetail>, VrccFailure> {
        self.service
            .model(id)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 批量查地图：开放数据，不需要连接。只返回在榜上的。
    pub async fn maps(&self, worlds: &[String]) -> Result<VrccBoard, VrccFailure> {
        self.service
            .maps(worlds)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    pub async fn status(&self) -> Result<VrccStatus, VrccFailure> {
        self.service
            .status()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 公告和停站。服务器还没有这个接口时为 `None`。
    pub async fn announcements(&self) -> Result<Option<VrccAnnouncements>, VrccFailure> {
        self.service
            .announcements()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 所有贴纸和材质名。服务器还没有这个接口时为 `None`。
    pub async fn stickers(&self) -> Result<Option<VrccStickers>, VrccFailure> {
        self.service
            .stickers()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    pub async fn begin_device_auth(
        &self,
        scope: Option<String>,
    ) -> Result<vrcx_0_application::vrcc::VrccDeviceAuthPrompt, VrccFailure> {
        self.service
            .begin_device_auth(scope.as_deref())
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    pub async fn poll_device_auth(
        &self,
        prompt: &vrcx_0_application::vrcc::VrccDeviceAuthPrompt,
    ) -> Result<vrcx_0_application::vrcc::VrccDeviceAuthStep, VrccFailure> {
        self.service
            .poll_device_auth(prompt)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    pub async fn disconnect(&self) -> Result<(), VrccFailure> {
        self.service
            .disconnect()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 最近的提醒。`mark` 为 `true` 时同时把已读状态同步到账号（跨设备）。
    ///
    /// 结果写进通知中心，与增量 poll 共用 id；read 缺失时不擅自标已读。
    pub async fn recent_notifications(
        &self,
        mark: bool,
    ) -> Result<VrccRecentNotifications, VrccFailure> {
        let owner = (self.owner)();
        let recent = self
            .service
            .recent_notifications(mark)
            .await
            .map_err(|error| VrccFailure::from_error(&error))?;
        ensure_notice_owner(&owner, &(self.owner)())?;
        if let Some(owner) = owner {
            self.persist_recent_for(&owner, &recent)?;
        }
        Ok(recent)
    }

    /// recent 与 poll 共用提醒编号空间；已读只采用服务端 read，不根据 mark 猜测。
    fn persist_recent_for(
        &self,
        owner: &vrcx_0_core::OwnerId,
        recent: &VrccRecentNotifications,
    ) -> Result<usize, VrccFailure> {
        persist_recent_notices(
            &self.db,
            owner,
            recent,
            &Self::service_name_for(self.config.as_ref()),
        )
    }

    pub async fn poll_notifications(
        &self,
    ) -> Result<vrcx_0_contracts::vrcc::VrccNotifications, VrccFailure> {
        self.service
            .poll_notifications()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 几处未读数。
    ///
    /// `refresh` 为 `false` 时只读后台轮询留下的缓存，不发请求——前端收到
    /// 「有变化」的事件时用这个，后台刚问过，不必再花一次。服务器还没有
    /// `me/unread` 时为 `None`。
    pub async fn unread(&self, refresh: bool) -> Result<Option<VrccUnread>, VrccFailure> {
        if !refresh {
            return Ok(self.service.cached_unread());
        }
        self.service
            .refresh_unread()
            .await
            .map(|result| result.map(|(counts, _)| counts))
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 通知中心。服务器还没有这个接口时为 `None`。
    pub async fn notes(&self) -> Result<Option<VrccNotes>, VrccFailure> {
        self.service
            .notes()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 兼容命令：同步 recent(false) 与 notes，不发远程 mark 写操作。
    ///
    /// 前端打开抽屉时按五分钟节流调用；后端接口限流由共享的 remote 执行。
    /// 本命令读取 recent（Reads）与 notes（MoreReads），两份额度各为每个授权每日 1000 次。
    /// 前端完整同步随后还调用 unread(true)，使用独立的每日 1500 次额度，不包含在本命令内。
    /// 实际网络请求可能因缓存、限流、错误或账号切换而减少。
    /// 两种接口分别落入提醒与 notes 编号空间。旧服务器缺 notes 仍保留 recent，
    /// 权限或写库失败返回错误而非成功条数。
    pub async fn sync_notes(&self) -> Result<usize, VrccFailure> {
        // 没连上时直接返回 0：抽屉每次打开都会调它，报错只会在日志里刷噪音。
        if !self.service.snapshot().connected {
            return Ok(0);
        }
        let Some(owner) = (self.owner)() else {
            return Ok(0);
        };
        let sender = Self::service_name_for(self.config.as_ref());
        sync_notice_sources(
            NoticeSyncContext {
                db: &self.db,
                owner: &owner,
                current_owner: self.owner.as_ref(),
                sender: &sender,
            },
            || self.service.recent_notifications(false),
            || self.service.notes(),
        )
        .await
    }

    /// 当前所在地图在地图榜上的状态。`off` 的地图返回 `None`（不给看）。
    pub async fn my_map(
        &self,
        world: &str,
    ) -> Result<Option<vrcx_0_contracts::vrcc::VrccMyMap>, VrccFailure> {
        self.service
            .my_map(world)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 公开地图页。不在榜上时（`404`）返回 `None`。
    pub async fn map_page(&self, world: &str) -> Result<Option<VrccMapPage>, VrccFailure> {
        self.service
            .map_page(world)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 社团公开页（1.18.0 起）。**不需要连接。**
    ///
    /// 没入驻、审核中、下架、只给成员看、不展示的，服务器一律回同样的 `404`
    /// ——看不出是哪一种，所以统一返回 `None`，界面那块不显示就是了。
    pub async fn club(&self, code: &str) -> Result<Option<VrccClubResponse>, VrccFailure> {
        self.service
            .club(code)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 所有公开社团（`GET /clubs`）。**不需要连接。**
    ///
    /// 顺序由服务器定死，这里不重排；`offset` / `limit` 原样往下传。
    pub async fn clubs(&self, limit: u32, offset: u32) -> Result<VrccClubs, VrccFailure> {
        self.service
            .clubs(limit, offset)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 玩家能看到的社团（`GET /me/clubs`）。需要 `clubs` 敏感权限。
    ///
    /// 16–17 岁星池、社团功能关着时也返回 `None`（`404 club_off`），
    /// 那是正常结论不是故障。
    pub async fn my_clubs(&self) -> Result<Option<VrccMyClubs>, VrccFailure> {
        self.service
            .my_clubs()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 一个社团的社团页（`GET /me/clubs/{code}`）。需要 `clubs`。
    pub async fn my_club(&self, code: &str) -> Result<Option<VrccMyClubResponse>, VrccFailure> {
        self.service
            .my_club(code)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 带令牌的地图页：完整短评列表 + 我的评分。需要 `maps` 普通权限。
    /// 不在榜上时（`404`）返回 `None`。
    pub async fn my_map_page(
        &self,
        world: &str,
        sort: Option<&str>,
    ) -> Result<Option<VrccMyMapPage>, VrccFailure> {
        self.service
            .my_map_page(world, sort)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 给地图打分 / 写短评。需要 `maps.rate` 敏感权限。
    ///
    /// 写操作不做任何重试：失败原样交给界面，由玩家决定要不要再点一次。
    pub async fn rate_map(
        &self,
        world: &str,
        score: i64,
        text: &VrccRatingText,
    ) -> Result<VrccMyMap, VrccFailure> {
        self.service
            .rate_map(world, score, text)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 删掉自己给这张图的评分。需要 `maps.rate`。
    pub async fn delete_map_rating(&self, world: &str) -> Result<(), VrccFailure> {
        self.service
            .delete_map_rating(world)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 给短评投票。需要 `maps.write` 敏感权限。写操作，不重试。
    pub async fn vote_map_content(
        &self,
        kind: VrccVoteKind,
        id: i64,
        vote: VrccVote,
    ) -> Result<VrccVoteResult, VrccFailure> {
        self.service
            .vote_map_content(kind, id, vote)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 玩家视角地图榜。需要 `maps` 普通权限。
    pub async fn my_board(
        &self,
        sort: VrccMyBoardSort,
        q: Option<&str>,
    ) -> Result<VrccMyBoard, VrccFailure> {
        self.service
            .my_board(sort, q)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 我打过分的地图。需要 `maps` 普通权限。
    pub async fn my_maps(&self) -> Result<VrccRatedMaps, VrccFailure> {
        self.service
            .my_maps()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    pub async fn today(&self) -> Result<VrccToday, VrccFailure> {
        self.service
            .today()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 「互相连上」的星友列表。需要 `mutuals` 敏感权限。
    pub async fn mutuals(&self) -> Result<vrcx_0_contracts::vrcc::VrccMutuals, VrccFailure> {
        self.service
            .mutuals()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 星轨相交：在同房间偶遇过的玩家列表。需要 `crossings` 敏感权限。
    ///
    /// `mark` 只在玩家真的打开「星轨相交」页时为 true —— 它会把已读同步到
    /// 账号，网页和手机上的红点跟着消。后台算未读数时必须传 false。
    pub async fn crossings(
        &self,
        mark: bool,
    ) -> Result<vrcx_0_contracts::vrcc::VrccCrossings, VrccFailure> {
        self.service
            .crossings(mark)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 只看「星轨相交对这个玩家可见吗」，不标已读。
    ///
    /// 界面在打开页面时先调这一条，拿到 `hidden` 再决定入口是否存在——
    /// 官方要求 `hide` 时不显示此模块，而那只有问过才知道。走的是独立的
    /// 本地限流槽，不会把玩家随后点开页签那次（带 `mark=1`）挡掉。
    pub async fn crossings_visibility(
        &self,
    ) -> Result<vrcx_0_contracts::vrcc::VrccCrossings, VrccFailure> {
        self.service
            .crossings_visibility()
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 星轨相交的完整星卡（1.13.0 起）。算第二份读的额度，不进后台轮询。
    ///
    /// 旧服务器上没有这个接口，返回 `None`。
    pub async fn crossing_cards(
        &self,
        mark: bool,
    ) -> Result<Option<vrcx_0_contracts::vrcc::VrccCrossingCards>, VrccFailure> {
        self.service
            .crossing_cards(mark)
            .await
            .map_err(|error| VrccFailure::from_error(&error))
    }

    /// 起一个后台轮询任务，把新提醒推成系统通知。
    ///
    /// **为什么要放到 Rust 侧**：原来轮询在前端（`useVrccController` 的
    /// `setTimeout`）。窗口隐藏到托盘后 WebView 仍存活（`window.hide()` 不销毁
    /// WebView），但 Chromium 会节流隐藏页面的定时器，60 秒的间隔可能被拉到
    /// 几分钟——而"后台也能收到提醒"恰恰是这个功能最重要的场景。
    ///
    /// 这里用 `TaskSupervisor::spawn_cancellable`，让任务随应用退出一起停，
    /// 不用自己管生命周期。
    ///
    /// 通知走 `NotificationDispatcher`，和 VRChat 自己的活动同一条投递链：
    /// 免打扰、隐私锁、通道偏好、图标解析、有序投递都在那里生效。
    ///
    /// ## 为什么不看「游戏是否在运行」
    ///
    /// 这条轮询只认两件事：令牌还能用、令牌带 `notifications` 权限。**刻意不判
    /// 断 VRChat 进程在不在**，所以没有 `is_game_running` 这一支——不是漏了，
    /// 是那一支会把功能砍掉一半：
    ///
    /// - 接口是**账号域**的。`me/notifications` 只认令牌，服务端既不掌握也无从
    ///   知道本机开没开游戏；「游戏在跑」在这条链路上没有任何语义。
    /// - 这是桌面陪伴端，不是游戏内插件。**站外提醒的价值峰恰好落在没开游戏的
    ///   时候**：有人连向你、有人私聊你、你的星友圈动态被留言，这时玩家正坐在
    ///   电脑前。按游戏进程开关轮询，等于把最有用的那一段静默关掉。
    /// - 投递侧早就不看游戏状态（`external_notice_delivery` 把 `desktop` 定成
    ///   `true`，正是为了「不该因为 VRChat 没开就丢掉」）。轮询反过来按游戏状态
    ///   开关，只会让两处打架：要么任务停了、通知永远排不出去，要么反过来。
    ///
    /// 星遇同频文档里写着「只在 VRChat 开着时问」。那句是给对方自家 VRCX 脚本
    /// 定的负载约定（提醒多由站内事件产生，而站内事件的高峰与「人在游戏里」相
    /// 关），不是接口的前提条件。该守住的是**频率**，那条已经守了：两次之间至
    /// 少 25 秒、按返回的 `every`（60 秒）加抖动、`me/unread` 走自己的
    /// [`Self::UNREAD_REFRESH_EVERY`]。真正浪费的是「没有新数据也照问」，那已经
    /// 按接口分开处理，而不是按游戏进程猜玩家想不想要提醒。
    ///
    /// 顺带记一个容易踩反的点：游标跨轮次保留，跳过若干轮不会把它清空，游戏启
    /// 动后的第一轮仍会带上一次 `since` 把中间那批拉回来。VRCX 重启也是一样：
    /// 位置从仓库里接回来（`VrccService::resume_poll_position`），只有超过一天、
    /// 或换了账号时才重新取位置。
    ///
    /// 页面也不依赖这条轮询：打开星遇同频页时前端自己按需拉
    /// `me/notifications/recent` 与 `me/unread`，所以这个任务在不在跑，不影响
    /// 页面上看到的数字。
    ///
    /// `event_sink` 用来告诉前端「有新数据了」或「连接失效了」。前端不再自己
    /// 轮询——双轨会让两边各拉一次、`mark` 语义互相打架，而且隐藏窗口时前端
    /// 定时器会被节流。
    pub fn spawn_background_poll(
        &self,
        supervisor: &vrcx_0_application_core::TaskSupervisor,
        dispatcher: Arc<crate::notification::NotificationDispatcher>,
        event_sink: Arc<dyn vrcx_0_application_core::RuntimeEventSink>,
        owner: vrcx_0_core::OwnerId,
        stop: Arc<std::sync::atomic::AtomicBool>,
    ) -> vrcx_0_application_core::TaskSpawnOutcome {
        let service = Arc::clone(&self.service);
        let db = Arc::clone(&self.db);
        let config = self.config.clone();
        let current_owner = Arc::clone(&self.owner);
        let base = Self::BACKGROUND_POLL_BASE;
        let jitter = Self::BACKGROUND_POLL_JITTER;

        // 令牌失效的通知**不在这里挂**：这条任务要等第一次「登录就绪」才起，
        // 而失效可能发生得更早。改在装配阶段挂一次，见
        // [`Self::install_session_expired_events`]。

        supervisor.spawn_cancellable(move |stop_token| {
            let service = Arc::clone(&service);
            let db = Arc::clone(&db);
            let dispatcher = Arc::clone(&dispatcher);
            let event_sink = Arc::clone(&event_sink);
            let owner = owner.clone();
            let current_owner = Arc::clone(&current_owner);
            let stop = Arc::clone(&stop);
            async move {
                // 去重状态在**所有轮次之间共享**，这是关键：服务端游标长期不动，
                // 只靠它判断会让同一条提醒每轮重弹一次（实测几十次）。
                let notified = NotifiedIds::default();
                // 通知图标也在轮次之间共享：第一次成功下载后就只用本地文件。
                let mut notice_icon = NoticeIcon::default();
                // `me/unread` 的上次询问时刻，同样跨轮次共享：它的节奏和提醒
                // 不是一回事（见 `UNREAD_REFRESH_EVERY`）。
                let mut unread_at: Option<Instant> = None;
                // 启动探针：没有它，分不清「轮询没起来」和「起来了但没数据」。
                tracing::info!(
                    interval_secs = base.as_secs(),
                    jitter_secs = jitter.as_secs(),
                    owner = %owner.as_str(),
                    "vrcc: background poll task started"
                );
                let mut round: u64 = 0;
                loop {
                    // 两个停止信号：应用退出（supervisor 的 token）或换账号
                    // （我们自己那个 atomic）。后者让「一个任务只服务一个账号」
                    // 成为可能——换号时旧任务自行退出，新任务另起。
                    if stop_token.is_stop_requested() {
                        tracing::info!(round, "vrcc: background poll stop requested");
                        return;
                    }
                    if stop.load(std::sync::atomic::Ordering::Acquire) {
                        tracing::info!(round, "vrcc: background poll superseded by account change");
                        return;
                    }
                    round = round.wrapping_add(1);
                    // 未连接时不必轮询：个人接口会直接报错。
                    // owner 由任务自身固定持有（见 spawn 的注释），不必再判空。
                    let snapshot = service.snapshot();
                    if snapshot.connected
                        && !scope_grants(snapshot.scope.as_deref(), "notifications")
                    {
                        // 令牌没有提醒权限（旧版本连上的只有 `profile`）：每轮都只会
                        // 换来 `403 scope`。玩家重新连接、拿到新令牌后自动恢复。
                        tracing::debug!(
                            round,
                            "vrcc: background poll skipped (token lacks notifications)"
                        );
                    } else if snapshot.connected {
                        // 每轮现取：玩家中途改语言时，写进通知中心的发送者名
                        // 和兜底标题都会跟着变。
                        let service_name = Self::service_name_for(config.as_ref());
                        let ctx = PollContext {
                            service: &service,
                            dispatcher: dispatcher.as_ref(),
                            db: &db,
                            notified: &notified,
                            icon: &mut notice_icon,
                            owner: &owner,
                            unread_at: &mut unread_at,
                            service_name: &service_name,
                            current_owner: current_owner.as_ref(),
                            // 这一代任务的第一次：角标和腕表要先有个数，见 `poll_once`。
                            cold_start: round == 1,
                        };
                        match poll_once(ctx).await {
                            Ok(outcome) => {
                                // 每一轮都记录结果，但用 debug：正常运行时不该刷屏，
                                // 排查时打开 RUST_LOG=debug 就有完整时间线。
                                tracing::debug!(
                                    round,
                                    fresh = outcome.fresh,
                                    persisted = outcome.persisted,
                                    unread = ?outcome.unread,
                                    toast_attempted = outcome.toast_attempted,
                                    changed = outcome.changed,
                                    "vrcc: background poll round finished"
                                );
                                // 只发一个「变了」的信号，具体数据前端自己拉。
                                // 不在事件里带提醒正文：那会把玩家内容写进
                                // 事件经手的所有层，多一条泄露面。
                                if let Some(event) = outcome.event_to_emit() {
                                    event_sink.emit(event, json!({}));
                                }
                            }
                            Err(error)
                                if classify_vrcc_error(&error).0 == VrccErrorKind::NeedsReauth =>
                            {
                                // 令牌已作废，应用层已经把它清掉了：之后几轮会因为
                                // 未连接而跳过，等玩家重新连接。告诉前端改显示的
                                // 事件由 `settle` 的回调发（见上面 `on_session_expired`），
                                // 这里不再重复发。
                                tracing::info!(
                                    round,
                                    "vrcc: token invalid, background poll idle until reconnect"
                                );
                            }
                            Err(error) => {
                                // 不把错误抛出去：一次失败不该杀掉整个轮询。
                                // 用 warn 而不是 debug：轮询连续失败是需要被看到的，
                                // 但它不是致命错误，所以不升级成 error 去污染错误日志。
                                tracing::warn!(round, %error, "vrcc: background poll failed");
                            }
                        }
                    } else {
                        tracing::debug!(round, "vrcc: background poll skipped (not connected)");
                    }
                    // 用带抖动的固定间隔。这里刻意用 `sleep` 而不是绝对时刻对齐：
                    // 唤醒后最多补一次，不会像"补 N 个周期"那样突发请求。
                    let every = Duration::from_secs(service.poll_every_secs().max(0) as u64);
                    let delay = base.max(every) + Duration::from_millis(jitter_millis(&jitter));
                    tracing::debug!(
                        round,
                        delay_ms = delay.as_millis() as u64,
                        "vrcc: background poll sleeping"
                    );
                    tokio::time::sleep(delay).await;
                }
            }
        })
    }
}

/// 一次轮询的结果，用于日志与事件判定。
///
/// 拆成结构体而不是裸 `bool`：排查时最常问的问题分别是「来了几条新的」、
/// 「现在几处未读」、「弹出去几次」，只回一个布尔值等于什么都没说。
#[derive(Clone, Copy, Debug, Default)]
struct PollOutcome {
    /// 这一轮 `me/notifications` 给的新提醒条数。
    fresh: usize,
    /// 实际尝试弹系统通知的次数（受 `MAX_NOTIFIED_PER_POLL` 限制）。
    toast_attempted: usize,
    /// `me/unread` 的合计；服务器还没有这个接口时为 `None`。
    unread: Option<i64>,
    /// 写进通知中心的条数。和 `fresh` 不同：这里包含超出弹窗上限的那几条。
    persisted: usize,
    /// 是否需要让前端刷新。
    changed: bool,
}

impl PollOutcome {
    /// 该给前端发哪个事件；`None` 表示这一轮没有变化，不必打扰前端。
    ///
    /// 抽成方法而不是在循环里写 `if outcome.changed`：这是「要不要通知前端」
    /// 的唯一判断点，值得单独钉住——写反了会导致界面永远不刷新（静默），
    /// 或者每轮都刷新（浪费）。
    fn event_to_emit(&self) -> Option<&'static str> {
        if self.changed {
            Some(VRCC_NOTICES_CHANGED_EVENT)
        } else {
            None
        }
    }
}

/// `me/unread` 这一轮该不该问。
///
/// 纯函数：不读时钟、不发请求，于是「多久问一次」可以脱离网络单独验。
///
/// 三个条件任一成立就问：
/// - 这一代任务的第一轮（`cold_start`）：角标和腕表要先有个数；
/// - 这一轮有新提醒：提醒变了，未读多半也变了；
/// - 距上一次已经过了 [`DesktopVrccRuntime::UNREAD_REFRESH_EVERY`]：兜住
///   「没有新提醒、但某处红点悄悄变了」的情况——星轨相交、私聊就是这么来的。
fn unread_refresh_due(cold_start: bool, fresh: usize, since_last: Option<Duration>) -> bool {
    if cold_start || fresh > 0 {
        return true;
    }
    match since_last {
        Some(elapsed) => elapsed >= DesktopVrccRuntime::UNREAD_REFRESH_EVERY,
        // 没有计时器（任务刚起来，或刚换过账号）：宁可多问一次。
        None => true,
    }
}

/// 一次轮询。
///
/// 1. `me/notifications?since=`：官方给桌面客户端设计的轮询，**没有每天上限**，
///    每次只给游标之后的新提醒，所以每条只弹一次。**手上没有位置时**（第一次
///    连、或恢复的位置已过期）不带游标，服务器只告诉「现在到哪了」，不给旧
///    提醒；能从仓库接回位置时，关掉 VRCX 期间到达的那些会在第一轮补进来——
///    全部落库，最多 [`MAX_NOTIFIED_PER_POLL`] 条弹系统通知。补的上限是 5 条：
///    这是官方对该接口的限制，不是我们截断的。
/// 2. `me/unread`（1.13.0 起）：几处红点的数字，每天 1500 次单独计数，给腕表和
///    页面角标。**按 [`DesktopVrccRuntime::UNREAD_REFRESH_EVERY`] 自己的节奏
///    问**：有新提醒时立刻问，否则最多两分钟一次，不再跟着提醒的 60 秒走
///    （见 [`unread_refresh_due`]）。
/// 3. 旧服务器没有 `me/unread` 时，只在刚连上或来了新提醒时拉一次「最近的提醒」
///    （每天 1000 次的第一份读），腕表的未读数靠它。
///
/// 原来每轮都拉「最近的提醒」：一分钟一次一整天要一千多次，超过第一份读的
/// 每天上限；而且只要玩家没在网页上看过，同一条提醒每轮都会再弹一次。
/// 一轮轮询用到的全部外部依赖。
///
/// 打包成结构体是因为参数到了 8 个，`clippy::too_many_arguments` 会拦下；而这些
/// 参数各自来自不同的借用源，没有哪一个能自然地当「主对象」去挂方法。
struct PollContext<'a> {
    service: &'a VrccService,
    dispatcher: &'a crate::notification::NotificationDispatcher,
    db: &'a DatabaseService,
    notified: &'a NotifiedIds,
    icon: &'a mut NoticeIcon,
    owner: &'a vrcx_0_core::OwnerId,
    unread_at: &'a mut Option<Instant>,
    service_name: &'a str,
    current_owner: &'a (dyn Fn() -> Option<vrcx_0_core::OwnerId> + Send + Sync),
    /// 这是这一代轮询任务的第一轮。
    ///
    /// 要单独传，**不能拿「有没有游标」代替**：游标会从仓库恢复（见
    /// `VrccService::resume_poll_position`），重启后的第一轮照样带着上次的位置，
    /// 但角标、腕表这些「启动就得有数」的东西仍然要重新问一遍。
    cold_start: bool,
}

async fn poll_once(ctx: PollContext<'_>) -> Result<PollOutcome, VrccError> {
    let PollContext {
        service,
        dispatcher,
        db,
        notified,
        icon,
        owner,
        unread_at,
        service_name,
        current_owner,
        cold_start,
    } = ctx;

    let fresh = match service.poll_notifications().await {
        Ok(result) => result.items,
        // 离上一次不到 25 秒（比如刚重新连上）：这一轮没有新的，下一轮补上。
        //
        // 认 `Throttled` 这一类而不是某个具体变体：本机最小间隔（`Gap`）和
        // 上一轮 429 的退避（`Backoff`）都算「现在不该问」，两种都静默跳过。
        Err(error) if error.is_throttled() => Vec::new(),
        Err(error) => return Err(error),
    };

    if current_owner().as_ref() != Some(owner) {
        tracing::warn!("vrcc: poll response discarded after account change");
        return Ok(PollOutcome::default());
    }

    // 落库要放在选通知之前：系统通知每轮最多弹 `MAX_NOTIFIED_PER_POLL` 条，
    // 但**这一轮拉到的每一条**都该进通知中心，否则超出的那几条就凭空消失了
    // ——游标已经过去，下一轮不会再给。
    let persisted = persist_notices(db, owner, &fresh, service_name);
    if persisted > 0 {
        tracing::debug!(
            persisted,
            "vrcc: notices written to the notification centre"
        );
    }

    // 只有真有新提醒时才去解析图标：没新提醒就不该产生任何额外流量。
    let icon_path = if fresh.is_empty() {
        None
    } else {
        icon.resolve(service).await
    };

    // 拉取与处理分开：`handle_recent_notices` 只接收数据、不看网络，
    // 于是「拿到什么样的数据 → 弹哪些通知」可以脱离服务端直接测。
    let mut outcome = handle_recent_notices(
        &fresh,
        dispatcher,
        notified,
        icon_path,
        Some(owner.clone()),
        service_name,
    );
    outcome.persisted = persisted;

    if unread_refresh_due(cold_start, fresh.len(), unread_at.map(|at| at.elapsed())) {
        // 记账放在请求**之前**：失败也算「问过了」。否则一次网络抖动就让重试
        // 变成每轮都撞一次，额度正是这么被吃掉的。
        *unread_at = Some(Instant::now());
        match service.refresh_unread().await {
            Ok(Some((counts, changed))) => {
                outcome.unread = Some(counts.total());
                outcome.changed |= changed;
            }
            Ok(None) => {
                if cold_start || !fresh.is_empty() {
                    match service.recent_notifications(false).await {
                        Ok(recent) => {
                            if current_owner().as_ref() != Some(owner) {
                                tracing::warn!(
                                    "vrcc: recent fallback discarded after account change"
                                );
                                return Ok(PollOutcome::default());
                            }
                            match persist_recent_notices(db, owner, &recent, service_name) {
                                Ok(written) => {
                                    outcome.persisted += written;
                                    outcome.changed = true;
                                }
                                Err(error) => {
                                    tracing::warn!(%error, "vrcc: recent fallback persistence failed")
                                }
                            }
                        }
                        Err(error)
                            if classify_vrcc_error(&error).0 == VrccErrorKind::NeedsReauth =>
                        {
                            return Err(error)
                        }
                        Err(error) => tracing::warn!(%error, "vrcc: recent notices refresh failed"),
                    }
                }
            }
            Err(error) if classify_vrcc_error(&error).0 == VrccErrorKind::NeedsReauth => {
                return Err(error)
            }
            // 未读数拿不到不影响提醒：记一笔，下一轮再试。
            Err(error) => tracing::warn!(%error, "vrcc: unread count failed"),
        }
    } else {
        // 没新提醒、也还没到点：这一轮不问未读，省下的是它自己的每日额度。
        tracing::debug!("vrcc: unread refresh skipped (cadence)");
    }
    Ok(outcome)
}

/// 已弹过通知的提醒 id 集合。
///
/// **为什么需要它**：服务端的 `read` 游标只在玩家主动标记已读时前进，而后台
/// 轮询用的是 `mark=false`（不该替他标已读，那是对的）。于是游标长期不动，
/// 同一条提醒在每一轮里都会被判成"未读"——实测每 60 秒重弹一次，同一条提醒
/// 弹了几十次。
///
/// 所以「未读」和「还没弹过」是两件事：
/// - 未读 = `id > read`，决定界面角标；
/// - 还没弹过 = 不在这个集合里，决定要不要发系统通知。
///
/// 只在内存里：它挡的是「同一代任务里游标不动」造成的重复弹窗。**跨重启的去重
/// 不靠它**，靠游标本身——从仓库接回来的位置已经越过了弹过的那几条，服务端不会
/// 再给一遍。
#[derive(Default)]
struct NotifiedIds {
    seen: std::sync::Mutex<std::collections::HashSet<i64>>,
}

impl NotifiedIds {
    /// 记下这批 id，返回其中**之前没见过**的那些。
    ///
    /// 判定与写入在同一次加锁内完成，避免两轮轮询交错时重复弹。
    fn take_new(&self, ids: impl IntoIterator<Item = i64>) -> Vec<i64> {
        let mut seen = match self.seen.lock() {
            Ok(seen) => seen,
            Err(error) => error.into_inner(),
        };
        let mut fresh = Vec::new();
        for id in ids {
            if seen.insert(id) {
                fresh.push(id);
            }
        }
        fresh
    }
}

struct NoticeSyncContext<'a> {
    db: &'a DatabaseService,
    owner: &'a vrcx_0_core::OwnerId,
    current_owner: &'a (dyn Fn() -> Option<vrcx_0_core::OwnerId> + Send + Sync),
    sender: &'a str,
}

/// 两个来源独立尝试；成功数据保留，任一失败仍返回错误。
///
/// 不扩展跨层错误合同：按 recent、notes 顺序保留首个完整 `VrccFailure`
/// （包括 UI 分类与权限），每个失败另记来源日志。换号优先终止，不再构造第二读。
async fn sync_notice_sources<R, N>(
    ctx: NoticeSyncContext<'_>,
    recent: impl FnOnce() -> R,
    notes: impl FnOnce() -> N,
) -> Result<usize, VrccFailure>
where
    R: std::future::Future<Output = Result<VrccRecentNotifications, VrccError>>,
    N: std::future::Future<Output = Result<Option<VrccNotes>, VrccError>>,
{
    let expected_owner = Some(ctx.owner.clone());
    ensure_notice_owner(&expected_owner, &(ctx.current_owner)())?;
    let recent = recent()
        .await
        .map_err(|error| VrccFailure::from_error(&error));
    // 失败响应也必须检查换号：不能因为 recent 失败而继续请求新账号。
    ensure_notice_owner(&expected_owner, &(ctx.current_owner)())?;
    let recent =
        recent.and_then(|recent| persist_recent_notices(ctx.db, ctx.owner, &recent, ctx.sender));
    let mut written = 0;
    let mut failure = match recent {
        Ok(count) => {
            written += count;
            None
        }
        Err(error) => {
            tracing::warn!(%error, "vrcc: recent notification sync failed");
            Some(error)
        }
    };

    ensure_notice_owner(&expected_owner, &(ctx.current_owner)())?;
    let notes = notes()
        .await
        .map_err(|error| VrccFailure::from_error(&error));
    ensure_notice_owner(&expected_owner, &(ctx.current_owner)())?;
    let notes = notes.and_then(|notes| match notes {
        Some(notes) => persist_notes(ctx.db, ctx.owner, &notes.notes, ctx.sender),
        None => Ok(0),
    });
    match notes {
        Ok(count) => written += count,
        Err(error) => {
            tracing::warn!(%error, "vrcc: notes sync failed");
            if failure.is_none() {
                failure = Some(error);
            }
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(written),
    }
}

/// await 前后只接受同一账号；失效响应不能写入新账号的通知表。
fn ensure_notice_owner(
    expected: &Option<vrcx_0_core::OwnerId>,
    current: &Option<vrcx_0_core::OwnerId>,
) -> Result<(), VrccFailure> {
    if expected == current {
        return Ok(());
    }
    tracing::warn!("vrcc: notification sync discarded after account change");
    Err(local_notice_failure("notification sync account changed"))
}

fn local_notice_failure(message: impl Into<String>) -> VrccFailure {
    VrccFailure {
        kind: VrccErrorKind::Other,
        layer: vrcx_0_vrcc_client::ErrorLayer::Client,
        need: None,
        transport_kind: None,
        op: None,
        message: message.into(),
    }
}

/// 接受官方 /match/ 相对路径或同站 HTTPS 地址，拒绝凭据、端口及其它站点。
fn safe_recent_url(raw: Option<&str>) -> Option<String> {
    let raw = raw?.trim();
    if (!raw.starts_with("/match/") && !raw.starts_with("https://"))
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return None;
    }
    if let Some(absolute) = raw.strip_prefix("https://") {
        let authority = absolute.split(['/', '?', '#']).next()?;
        if authority.contains([':', '@']) {
            return None;
        }
    }
    let origin = url::Url::parse(vrcx_0_vrcc_client::VRCC_SITE_ORIGIN).ok()?;
    let resolved = origin.join(raw).ok()?;
    if resolved.scheme() != "https"
        || resolved.host_str() != origin.host_str()
        || !resolved.username().is_empty()
        || resolved.password().is_some()
        || resolved.port().is_some()
        || !resolved.path().starts_with("/match/")
    {
        return None;
    }
    Some(resolved.to_string())
}

fn recent_notice_row(
    item: &vrcx_0_contracts::vrcc::VrccRecentNotificationItem,
    read: Option<i64>,
    now: &str,
    sender: &str,
) -> serde_json::Value {
    let mut row = notice_row(
        &vrcx_0_contracts::vrcc::VrccNotificationItem {
            id: item.id,
            title: item.title.clone(),
            body: item.body.clone(),
            at: item.at,
            kind: item.kind.clone(),
        },
        now,
        sender,
    );
    // recent 原正文包括显式空串，不用标题替代服务端实际给出的 body。
    if let Some(body) = &item.body {
        row["message"] = json!(body);
    }
    row["seen"] = json!(read.is_some_and(|read| item.id <= read));
    row["details"] = json!({"vrcc": {"noticeId": item.id, "title": item.title}});
    if let Some(url) = safe_recent_url(item.url.as_deref()) {
        row["details"]["vrcc"]["url"] = json!(url);
    }
    row
}

fn persist_recent_notices(
    db: &DatabaseService,
    owner: &vrcx_0_core::OwnerId,
    recent: &VrccRecentNotifications,
    sender: &str,
) -> Result<usize, VrccFailure> {
    let now = vrcx_0_core::time::now_iso();
    let rows = recent
        .items
        .iter()
        .map(|item| recent_notice_row(item, recent.read, &now, sender))
        .collect();
    vrcx_0_outbound_adapters::write_vrcc_notice_batch(
        db,
        owner.as_str(),
        rows,
        recent
            .read
            .map(|read| (DesktopVrccRuntime::NOTICE_ROW_ID_PREFIX, read)),
    )
    .map_err(|error| {
        tracing::warn!(%error, "vrcc: recent notice batch persistence failed");
        local_notice_failure(error.to_string())
    })?;
    Ok(recent.items.len())
}

/// 把一条提醒写成通知中心的一行。
///
/// 纯函数：不碰库、不读时钟（时间由调用方给）。行的形状在这里收口，
/// 于是「写进去会长什么样」可以脱离数据库单独验。
///
/// `fallback_created_at` 用于提醒没带 `at` 的场合。`at` 是毫秒时间戳，
/// 而列里要的是 RFC3339：`created_at` 既参与 SQL 排序，也被前端 `Date.parse`
/// 读，写成裸数字两边都不认。
fn notice_row(
    notice: &vrcx_0_contracts::vrcc::VrccNotificationItem,
    fallback_created_at: &str,
    sender: &str,
) -> serde_json::Value {
    let created_at = notice
        .at
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(vrcx_0_core::time::iso_millis)
        .unwrap_or_else(|| fallback_created_at.to_string());
    let title = notice.title.as_deref().unwrap_or_default().trim();
    let body = notice.body.as_deref().unwrap_or_default();
    // 正文原样保留（包括空白与换行），不拼接标题。
    //
    // 抽屉行经 `getNotificationMessage` 会把 `title` 与 `message` 两列**再拼
    // 一次**；先前把标题拼进正文，又让 `title` 与发送者同名，于是同一条提醒
    // 在抽屉里会显示成「星遇同频 星遇同频 …」。两者只留一处：标题走 `title`，
    // 正文走 `message`。正文缺失时退回标题，免得留下空白行。
    let message = if body.is_empty() { title } else { body };
    let row = json!({
        "id": format!("{}{}", DesktopVrccRuntime::NOTICE_ROW_ID_PREFIX, notice.id),
        "createdAt": created_at,
        "updatedAt": created_at.clone(),
        // 空串表示不过期：这些行是给玩家回查的历史，不该自己消失。
        "expiresAt": "",
        // 提醒没有 VRChat 的用户或世界可跳，落点只能写在 link 上。
        "link": DesktopVrccRuntime::NOTICE_ROW_LINK,
        "linkText": String::new(),
        // 发送者同时写进 `title` 与 `senderUsername`：抽屉行经 `getSenderName`
        // 读后者，表格页经 `view.actor.name`（= `firstText(title)`）读前者，
        // 两处各取一路。
        "title": sender,
        "message": message,
        // 未读：抽屉的红点、侧边栏角标都认这个字段。
        "seen": false,
        // 留空，`openSender` 据此落到 `link` 分支，而不是去开一个不存在的玩家资料。
        "senderUserId": String::new(),
        "senderUsername": sender,
        // 提醒没有配图。显式写空串而不是省掉这一列：省掉时 persistence 读不到键、
        // 也会落成空串，两种写法等价；写出来是为了让下面的键集合断言能钉住
        // 「产出的键 == 表里的列」这个完整不变量（少写一列就是漏一列）。
        "imageUrl": "",
        "data": {},
        "responses": [],
        "details": {},
    });
    with_vrcc_notification_fields(row, notice.kind.as_deref())
}

/// 统一星遇通知行的三列：来源、固定的 `vrcc.notice` 类型、上游事件种类。
fn with_vrcc_notification_fields(
    mut row: serde_json::Value,
    kind: Option<&str>,
) -> serde_json::Value {
    row["type"] = json!(VRCC_NOTIFICATION_SOURCE.notice_type);
    row["source"] = json!(VRCC_NOTIFICATION_SOURCE.source);
    if let Some(kind) = kind.filter(|kind| !kind.trim().is_empty()) {
        row["eventKind"] = json!(kind);
    }
    row
}

/// 把这一轮的提醒写进通知中心。
///
/// 逐条写、单条失败只记日志：一条写不进去不该让整批作废，更不该影响本轮
/// 已经发出去的系统通知。返回写成功的条数，只用于日志。
///
/// 重复写同一条是无害的：`notification_add_v2` 按 id 冲突合并，而
/// `seen` 取两边较大的那个，所以不会把玩家已经读过的行又变回未读。
fn persist_notices(
    db: &DatabaseService,
    owner: &vrcx_0_core::OwnerId,
    items: &[vrcx_0_contracts::vrcc::VrccNotificationItem],
    sender: &str,
) -> usize {
    if items.is_empty() {
        return 0;
    }
    let now = vrcx_0_core::time::now_iso();
    let mut written = 0usize;
    for item in items {
        let row = notice_row(item, &now, sender);
        match vrcx_0_outbound_adapters::upsert_vrcc_notice_row(db, owner.as_str(), row) {
            Ok(()) => written += 1,
            Err(error) => {
                // 只记编号，不记正文：提醒内容属于玩家数据。
                tracing::warn!(
                    notice_id = item.id,
                    %error,
                    "vrcc: notice could not be written to the notification centre"
                );
            }
        }
    }
    written
}

/// 一条 notes 的落点。
///
/// 星遇的提醒大多自带「去哪」，照着写成 scheme，前端按 scheme 分派：
///
/// - `vrcc:map:<wrld>` —— 地图提醒（「给它打个分吧」）：直接打开 VRCX-0 自己的
///   世界卡片，比把人丢到浏览器有用；
/// - `vrcc:post:<id>` —— 星友圈动态：落到星遇页；
/// - `vrcc:notifications` —— 其余：星遇的「提醒」页。
///
/// `world` 只认 `wrld_` 开头（契约里它可能是空串或别的形态），别拿脏值去拼
/// 一条点开没反应的通知。
fn note_link(note: &vrcx_0_contracts::vrcc::VrccNote) -> String {
    let world = note.world.as_deref().unwrap_or_default().trim();
    if world.starts_with("wrld_") {
        return format!("vrcc:map:{world}");
    }
    match note.post {
        Some(post) => format!("vrcc:post:{post}"),
        None => DesktopVrccRuntime::NOTICE_ROW_LINK.to_string(),
    }
}

/// 把一条 `me/notes` 事实写成通知中心的一行。
///
/// `seen` 采用服务端结论，`details.vrcc` 保留编号和跳转信息。
fn note_row(
    note: &vrcx_0_contracts::vrcc::VrccNote,
    fallback_created_at: &str,
    sender: &str,
) -> serde_json::Value {
    let created_at = note
        .at
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(vrcx_0_core::time::iso_millis)
        .unwrap_or_else(|| fallback_created_at.to_string());
    let text = note.text.as_deref().unwrap_or_default().trim();
    let row = json!({
        "id": format!("{}{}", DesktopVrccRuntime::NOTE_ROW_ID_PREFIX, note.id),
        "createdAt": created_at,
        "updatedAt": created_at.clone(),
        // 和提醒行一样永不过期：这些是给玩家回查的历史。
        "expiresAt": "",
        "link": note_link(note),
        "linkText": String::new(),
        "title": sender,
        "message": text,
        // 服务端说看过了就是看过了；老服务器没有 `seen` 时按未读处理。
        "seen": note.seen.unwrap_or(false),
        "senderUserId": String::new(),
        "senderUsername": sender,
        "imageUrl": String::new(),
        "data": {},
        "responses": [],
        "details": {
            "vrcc": {
                "noteId": note.id,
                "post": note.post,
                "world": note.world.as_deref().unwrap_or_default(),
                // 对方的身份（星号 / VRChat 用户 ID）**这一格拿不到**：`/me/notes`
                // 只给 `{id, kind, text, at, seen, post, world}`，没有星号，也就
                // 没有星卡、没有头像。曾经按「笔记编号 == 星号」去 `me/mutuals`
                // 里猜——两者不是同一个编号空间，那是在给玩家配错别人的头像。
                // 身份要靠 `me/inbox` / `me/mutuals` 那一层，不在这行里编。
            }
        },
    });
    with_vrcc_notification_fields(row, note.kind.as_deref())
}

/// 把一页 `me/notes` 写进通知中心。失败明确返回，不伪装同步成功。
fn persist_notes(
    db: &DatabaseService,
    owner: &vrcx_0_core::OwnerId,
    notes: &[vrcx_0_contracts::vrcc::VrccNote],
    sender: &str,
) -> Result<usize, VrccFailure> {
    if notes.is_empty() {
        return Ok(0);
    }
    let now = vrcx_0_core::time::now_iso();
    let rows = notes
        .iter()
        .map(|note| note_row(note, &now, sender))
        .collect();
    vrcx_0_outbound_adapters::write_vrcc_notice_batch(db, owner.as_str(), rows, None).map_err(
        |error| {
            tracing::warn!(%error, "vrcc: note batch persistence failed");
            local_notice_failure(error.to_string())
        },
    )?;
    Ok(notes.len())
}

/// 处理一批刚拉到的新提醒：挑出要弹的、交给通知分发器。
///
/// 这个函数不发请求也不读时钟，是排查「为什么没弹」时最该被测试覆盖的一段。
///
/// **为什么改成走 `NotificationDispatcher`**：早先这里直接调
/// `DesktopNotifier::show()`，等于绕过了整条通知链——免打扰、隐私锁、
/// 通道偏好、图标解析、有序投递全都不生效，而且「VR 内也提醒」根本没实现
/// （`show()` 只弹桌面 toast）。现在把每条提醒包装成一个 `ActivityDelivery`，
/// 交给同一套实现。
///
/// `icon` 是通知图标的本地路径（Windows toast 只接受本地文件，不接受 URL）。
/// 传 `None` 也能正常发通知，只是没有图。
fn handle_recent_notices(
    items: &[vrcx_0_contracts::vrcc::VrccNotificationItem],
    dispatcher: &crate::notification::NotificationDispatcher,
    notified: &NotifiedIds,
    icon: Option<&std::path::Path>,
    owner: Option<vrcx_0_core::OwnerId>,
    service_name: &str,
) -> PollOutcome {
    tracing::debug!(fresh = items.len(), "vrcc: fetched new notices");

    // 决策与投递分开：`select_notices_to_notify` 是纯函数，可以脱离网络和
    // 通知桥单独测。这里只负责把它选出来的结果包装成通知。
    let selection = select_notices_to_notify(items, MAX_NOTIFIED_PER_POLL, service_name);

    // 真正要弹的是「选中 且 之前没弹过」的那些。`?since=` 由服务端保证每条只给
    // 一次，但重连、换号、或服务器重发同一批时仍可能重复，本地这一层不能省。
    let candidates = selection.notices;
    let fresh_ids = notified.take_new(candidates.iter().map(|notice| notice.id));
    let notices: Vec<_> = candidates
        .into_iter()
        .filter(|notice| fresh_ids.contains(&notice.id))
        .collect();
    // 本轮被本地去重挡下的条数：非零说明「服务端又给了一遍已经弹过的」，
    // 值得在 debug 里看见。
    let already_notified = fresh_ids.len().saturating_sub(notices.len());

    if selection.skipped > 0 {
        // 一轮来了太多：老的那几条不弹，在「提醒」页里看得到。
        tracing::warn!(
            fresh = items.len(),
            limit = MAX_NOTIFIED_PER_POLL,
            skipped = selection.skipped,
            "vrcc: new notices exceed per-poll toast limit; older ones not toasted"
        );
    }
    if already_notified > 0 {
        tracing::debug!(
            already_notified,
            "vrcc: skipped notices already notified in a previous round"
        );
    }

    let mut toast_attempted = 0usize;
    for (notice, action) in plan_notice_deliveries(&notices, owner.as_ref()) {
        // **必须带 action**，不只是为了点击跳转。
        //
        // `TauriDesktopNotifier::show` 有两条分支：
        // - action 为 Some → winrt（`Toast::icon(path, …)`，真能带图）
        // - action 为 None → tauri-plugin-notification，它调的是
        //   `notify_rust::Notification::icon()`，而那个方法在 Windows 上是
        //   空操作（Windows 需要的是 `image_path()`）。于是图标被静默吞掉。
        //
        // 实测证据：不带 action 时，系统通知库里的 toast XML 里没有
        // `<image>` 元素，尽管我们确实传了标的文件。
        //
        // 拿不到 owner（未登录）时退回 None：那时没有可跳转的目标，
        // 图标也就跟着没有——比弹出一个点了没反应的通知要好。
        dispatcher.emit_external_notice(external_notice_delivery(&notice), action, icon);
        // 只记 id 与长度，不记正文：提醒内容属于玩家数据。
        tracing::info!(
            notice_id = notice.id,
            body_len = notice.body.as_deref().map(str::len).unwrap_or(0),
            icon = icon.is_some(),
            "vrcc: notice handed to the notification dispatcher"
        );
        toast_attempted += 1;
    }

    PollOutcome {
        fresh: items.len(),
        toast_attempted,
        unread: None,
        persisted: 0,
        changed: !items.is_empty(),
    }
}

/// 把一条星遇同频提醒包装成活动投递对象。
///
/// ## 为什么是 `ActivityKind::VrccNotice`
///
/// 以前借用 `ActivityKind::External`，和 VRChat 的 `Event` **共用同一条 catalog
/// 行**：设置页里没有「星遇的提醒」这一行，关掉「外部事件」还会连带关掉它。
/// 现在星遇有自己的 kind 与 `ActivityCategory::ExternalSource`，玩家可以只关
/// 它一个。正文仍走 `literal_body`——原样照抄，不做任何键值替换。
///
/// 标题用「星遇同频」：那是对方的**服务名**（不是社区名，也不是 logo），
/// 只作文字归属使用，符合其《使用要求》对文字署名的允许。
///
/// ## 三个通道布尔值
///
/// - `desktop: true`：站外提醒的核心诉求，不该因为「VRChat 没开」就被丢掉；
/// - `vr: true`：戴着头显时也该看到（具体有没有画布由各 overlay 通道自己判断）；
/// - `tts: true`：只声明朗读资格；dispatcher 还会与 VrccNotice 的 TTS 规则
///   （catalog 默认 Off）及全局 `notification_tts` 偏好取交集，不会直接开启朗读。
///
/// `webhook` / `widget` 保持 `false`：这两条通道不在当前功能范围内。
fn external_notice_delivery(
    notice: &NoticeToNotify,
) -> vrcx_0_application_activity::ActivityDelivery {
    use vrcx_0_application_activity::{
        activity_category, ActivityActorRelation, ActivityContent, ActivityDelivery, ActivityEntry,
        ActivityText,
    };
    use vrcx_0_contracts::activity::ActivityKind;

    ActivityDelivery {
        entry: ActivityEntry {
            // 提醒 id 本身就是稳定的单调递增值，直接用。
            sequence: notice.id.unsigned_abs(),
            source_id: format!("vrcc:{}", notice.id),
            kind: ActivityKind::VrccNotice,
            // 归哪一档由 catalog 说了算（`ExternalSource`），宿主不再硬编码第二份。
            category: activity_category(ActivityKind::VrccNotice),
            created_at: String::new(),
            // 星遇同频的提醒没有 VRChat 用户/世界 ID，这三个字段留空。
            actor_user_id: String::new(),
            actor_display_name: String::new(),
            actor_relation: ActivityActorRelation::None,
            content: ActivityContent {
                icon: "system".to_string(),
                // 服务名走语言目录，渲染期按界面语言取（`vrcc.title`）。
                title: ActivityText::message(vrcx_0_i18n::OverlayMessage::vrcc_title()),
                body: ActivityText::literal(notice.body.as_deref().unwrap_or_default()),
                // 图标是**已经缓存好的本地文件**，不是 URL。通知层只从
                // `image_url` 出发去解析（VRChat 资产或远程 URL），都不接受
                // 本地路径，所以这里留空；本地图标由 `icon_path` 那条旁路交给
                // toast（见 `emit_external_notice` 的 action + icon 处理）。
                image_url: String::new(),
                ..ActivityContent::default()
            },
        },
        desktop: true,
        vr: true,
        hmd: false,
        webhook: false,
        tts: true,
        widget: false,
    }
}

/// 把选中的提醒配上各自的点击落点。
///
/// 纯函数：不碰网络、不碰通知桥、不读时钟。它的存在价值是让「点了通知会
/// 跳到哪」可以脱离投递链单独验证——那是玩家能直接感知的一段。
///
/// 拿不到 owner（未登录）时 action 为 `None`：那时没有可跳转的会话，
/// 弹一个点了没反应的通知比没有图更糟。
fn plan_notice_deliveries(
    notices: &[NoticeToNotify],
    owner: Option<&vrcx_0_core::OwnerId>,
) -> Vec<(
    NoticeToNotify,
    Option<crate::notification::DesktopNotificationAction>,
)> {
    notices
        .iter()
        .map(|notice| {
            let action = owner.and_then(|owner| {
                crate::notification::DesktopNotificationAction::open_vrcc(
                    owner,
                    Some(&notice.id.to_string()),
                )
            });
            (notice.clone(), action)
        })
        .collect()
}

/// 每次轮询最多弹几条。
///
/// `me/notifications` 一次最多给 5 条，全弹出来会刷屏。
const MAX_NOTIFIED_PER_POLL: usize = 3;

/// 在 `0..jitter` 里取一个伪随机毫秒数。
///
/// 不用 `rand` crate：只要一个够散的抖动，混入当前时间纳秒即可，
/// 避免为这点需求引入依赖。
fn jitter_millis(jitter: &Duration) -> u64 {
    let span = jitter.as_millis().max(1) as u64;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.subsec_nanos() as u64)
        .unwrap_or(0);
    now % span
}

/// 通知图标的本地缓存状态。
///
/// **为什么下载而不是打包进仓库**：官方《使用要求》第 17 条把「星遇同频的
/// 图标」列为不可作为我方品牌使用，它是对方的美术资产。运行时取用并在本地
/// 缓存不构成再分发；顺带官方换图标时我们也能跟着变。
///
/// 失败**不阻断通知**：图标是锦上添花，不是发通知的前置条件。失败后下一轮
/// 会再试（而不是本会话放弃），因为「启动时正好没网」不该永久失去图标。
#[derive(Default)]
struct NoticeIcon {
    path: Option<std::path::PathBuf>,
}

impl NoticeIcon {
    /// 拿到图标的本地路径；已缓存则直接返回，不再联网。
    async fn resolve(&mut self, service: &VrccService) -> Option<&std::path::Path> {
        if self.path.is_some() {
            return self.path.as_deref();
        }
        match ensure_notice_icon(service).await {
            Some(path) => {
                self.path = Some(path);
                self.path.as_deref()
            }
            None => None,
        }
    }
}

/// 确保通知图标已缓存在本地，返回它的路径。
async fn ensure_notice_icon(service: &VrccService) -> Option<std::path::PathBuf> {
    let dir = vrcx_0_platform::app_paths::default_app_data_dir().ok()?;
    let target = dir.join(DesktopVrccRuntime::NOTICE_ICON_FILE);
    if target.is_file() {
        return Some(target);
    }

    let bytes = match service
        .fetch_site_asset(DesktopVrccRuntime::NOTICE_ICON_PATH)
        .await
    {
        Ok(bytes) => bytes,
        Err(error) => {
            tracing::debug!(%error, "vrcc: notice icon fetch failed; notifications will have no icon");
            return None;
        }
    };
    if bytes.is_empty() {
        tracing::debug!("vrcc: notice icon response was empty");
        return None;
    }

    // 先写临时文件再改名：避免下载中断留下半个 PNG —— 那会让后续每一轮
    // 都认为「已缓存」，却渲染不出图标。
    let temp = dir.join(format!("{}.tmp", DesktopVrccRuntime::NOTICE_ICON_FILE));
    if let Err(error) = std::fs::write(&temp, &bytes) {
        tracing::debug!(%error, "vrcc: notice icon write failed");
        return None;
    }
    if let Err(error) = std::fs::rename(&temp, &target) {
        let _ = std::fs::remove_file(&temp);
        tracing::debug!(%error, "vrcc: notice icon rename failed");
        return None;
    }
    tracing::info!(
        bytes = bytes.len(),
        path = %target.display(),
        "vrcc: notice icon cached"
    );
    Some(target)
}

/// 一条准备好投递的通知（已经从契约类型里摘出来，便于测试构造）。
#[derive(Clone, Debug, PartialEq, Eq)]
struct NoticeToNotify {
    id: i64,
    title: String,
    body: Option<String>,
}

/// `select_notices_to_notify` 的结果。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct NoticeSelection {
    /// 本轮要弹的通知，已按 `limit` 截断，旧的在前。
    notices: Vec<NoticeToNotify>,
    /// 因超出 `limit` 而没弹的条数。
    ///
    /// 游标已经过去了，它们不会在下一轮再来，只能在「提醒」页里看到。
    /// 单独暴露而不是让调用方再数一遍：日志里要靠它说话。
    skipped: usize,
}

/// 决定这一轮该弹哪些通知。
///
/// 纯函数：不碰网络、不碰通知桥、不读时钟。
///
/// 规则：
/// - `items` 都是游标之后的新提醒（旧的在前），不用再判已读；
/// - 最多弹 `limit` 条，挑最新的那几条，按时间顺序弹，最新的落在最上面；
/// - 标题为空时用「星遇同频」，避免弹出一个没有标题的空通知。
fn select_notices_to_notify(
    items: &[vrcx_0_contracts::vrcc::VrccNotificationItem],
    limit: usize,
    fallback_title: &str,
) -> NoticeSelection {
    let skipped = items.len().saturating_sub(limit);
    let notices = items[skipped..]
        .iter()
        .map(|item| NoticeToNotify {
            id: item.id,
            title: item
                .title
                .clone()
                .filter(|title| !title.trim().is_empty())
                .unwrap_or_else(|| fallback_title.to_string()),
            body: item.body.clone(),
        })
        .collect();
    NoticeSelection { notices, skipped }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vrcx_0_contracts::vrcc::VrccNotificationItem;

    #[tokio::test]
    async fn sync_reads_recent_when_notes_absent_and_reports_scope_failures_and_owner_changes() {
        let path = std::env::temp_dir().join(format!(
            "vrcc-sync-{}-{}.sqlite3",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let db = DatabaseService::new(&path).unwrap();
            let owner = vrcx_0_core::OwnerId::new("usr_self");
            let current = std::sync::Mutex::new(Some(owner.clone()));
            let get_owner = || current.lock().unwrap().clone();
            let ctx = || NoticeSyncContext {
                db: &db,
                owner: &owner,
                current_owner: &get_owner,
                sender: "sender",
            };
            let recent = || async {
                Ok(
                    serde_json::from_value::<VrccRecentNotifications>(json!({"read":null,"items":[
                        {"id":42,"body":"正文","at":1700000000000_i64,"url":"/match/inbox"}
                    ]}))
                    .unwrap(),
                )
            };
            assert_eq!(
                sync_notice_sources(ctx(), recent, || async { Ok(None) })
                    .await
                    .unwrap(),
                1
            );
            let denied = sync_notice_sources(ctx(), recent, || async {
                Err(VrccError::new(
                    vrcx_0_vrcc_client::ErrorLayer::Server,
                    vrcx_0_vrcc_client::ErrorDetail::Http(vrcx_0_vrcc_client::HttpDetail {
                        status: 403,
                        error: "scope".into(),
                        need: Some("notes".into()),
                        ..Default::default()
                    }),
                ))
            })
            .await
            .unwrap_err();
            assert_eq!(denied.kind, VrccErrorKind::MissingScope);
            assert_eq!(denied.need.as_deref(), Some("notes"));
            let switched = sync_notice_sources(ctx(), recent, || async {
                *current.lock().unwrap() = Some(vrcx_0_core::OwnerId::new("usr_other"));
                tokio::task::yield_now().await;
                Ok(Some(
                    serde_json::from_value::<VrccNotes>(
                        json!({"notes":[{"id":7,"text":"must not persist"}]}),
                    )
                    .unwrap(),
                ))
            })
            .await;
            assert!(switched.is_err());
            let connection = rusqlite::Connection::open(&path).unwrap();
            let count: i64 = connection
                .query_row("SELECT COUNT(*) FROM usrself_notifications_v2", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 1);
            *current.lock().unwrap() = Some(owner.clone());
            let notes_called = std::sync::atomic::AtomicBool::new(false);
            assert!(sync_notice_sources(
                ctx(),
                || async {
                    *current.lock().unwrap() = None;
                    tokio::task::yield_now().await;
                    recent().await
                },
                || {
                    notes_called.store(true, std::sync::atomic::Ordering::Relaxed);
                    async { Ok(None) }
                }
            )
            .await
            .is_err());
            assert!(!notes_called.load(std::sync::atomic::Ordering::Relaxed));
        }
        let _ = std::fs::remove_file(path);
    }

    fn sync_scope_error(scope: &str, op: &'static str) -> VrccError {
        VrccError::new(
            vrcx_0_vrcc_client::ErrorLayer::Server,
            vrcx_0_vrcc_client::ErrorDetail::Http(vrcx_0_vrcc_client::HttpDetail {
                status: 403,
                error: "scope".into(),
                need: Some(scope.into()),
                op: Some(op),
                ..Default::default()
            }),
        )
    }

    fn sync_recent_fixture() -> VrccRecentNotifications {
        serde_json::from_value(json!({"items":[{"id":42,"body":"recent"}]})).unwrap()
    }

    fn sync_notes_fixture() -> Option<VrccNotes> {
        Some(serde_json::from_value(json!({"notes":[{"id":7,"text":"notes"}]})).unwrap())
    }

    async fn run_sync_sources_fixture(
        recent: Result<VrccRecentNotifications, VrccError>,
        notes: Result<Option<VrccNotes>, VrccError>,
    ) -> (Result<usize, VrccFailure>, Vec<String>, bool) {
        let path = std::env::temp_dir().join(format!(
            "vrcc-sync-sources-{}-{}.sqlite3",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let result = {
            let db = DatabaseService::new(&path).unwrap();
            let owner = vrcx_0_core::OwnerId::new("usr_self");
            let get_owner = || Some(owner.clone());
            let notes_called = std::sync::atomic::AtomicBool::new(false);
            let result = sync_notice_sources(
                NoticeSyncContext {
                    db: &db,
                    owner: &owner,
                    current_owner: &get_owner,
                    sender: "sender",
                },
                || async { recent },
                || {
                    notes_called.store(true, std::sync::atomic::Ordering::Relaxed);
                    async { notes }
                },
            )
            .await;
            let connection = rusqlite::Connection::open(&path).unwrap();
            let has_table: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='usrself_notifications_v2')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let ids = if has_table {
                connection
                    .prepare("SELECT id FROM usrself_notifications_v2 ORDER BY id")
                    .unwrap()
                    .query_map([], |row| row.get::<_, String>(0))
                    .unwrap()
                    .collect::<Result<Vec<_>, _>>()
                    .unwrap()
            } else {
                Vec::new()
            };
            (
                result,
                ids,
                notes_called.load(std::sync::atomic::Ordering::Relaxed),
            )
        };
        let _ = std::fs::remove_file(path);
        result
    }

    #[tokio::test]
    async fn sync_recent_failure_still_persists_notes_and_preserves_ui_failure() {
        let error = sync_scope_error("notifications", "me/notifications/recent");
        let expected = VrccFailure::from_error(&error);
        let (result, ids, notes_called) =
            run_sync_sources_fixture(Err(error), Ok(sync_notes_fixture())).await;
        assert_eq!(result.unwrap_err(), expected);
        assert_eq!(ids, ["vrcc_n_7"]);
        assert!(notes_called);
    }

    #[tokio::test]
    async fn sync_notes_failure_keeps_recent_and_preserves_ui_failure() {
        let error = sync_scope_error("notes", "me/notes");
        let expected = VrccFailure::from_error(&error);
        let (result, ids, notes_called) =
            run_sync_sources_fixture(Ok(sync_recent_fixture()), Err(error)).await;
        assert_eq!(result.unwrap_err(), expected);
        assert_eq!(ids, ["vrcc_42"]);
        assert!(notes_called);
    }

    #[tokio::test]
    async fn sync_both_sources_fail_returns_complete_first_failure_after_both_attempts() {
        let error = sync_scope_error("notifications", "me/notifications/recent");
        let expected = VrccFailure::from_error(&error);
        let (result, ids, notes_called) =
            run_sync_sources_fixture(Err(error), Err(sync_scope_error("notes", "me/notes"))).await;
        assert_eq!(result.unwrap_err(), expected);
        assert!(ids.is_empty());
        assert!(notes_called);
    }

    #[tokio::test]
    async fn sync_account_change_is_terminal_even_when_recent_fails() {
        let path = std::env::temp_dir().join(format!(
            "vrcc-sync-switch-{}-{}.sqlite3",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let db = DatabaseService::new(&path).unwrap();
            let owner = vrcx_0_core::OwnerId::new("usr_self");
            // 覆盖成功/失败响应，以及换号/退出登录；第二读连构造都不允许。
            for recent_fails in [false, true] {
                for next_owner in [None, Some(vrcx_0_core::OwnerId::new("usr_other"))] {
                    let current = std::sync::Mutex::new(Some(owner.clone()));
                    let get_owner = || current.lock().unwrap().clone();
                    let notes_called = std::sync::atomic::AtomicBool::new(false);
                    let failure = sync_notice_sources(
                        NoticeSyncContext {
                            db: &db,
                            owner: &owner,
                            current_owner: &get_owner,
                            sender: "sender",
                        },
                        || async {
                            *current.lock().unwrap() = next_owner;
                            tokio::task::yield_now().await;
                            if recent_fails {
                                Err(sync_scope_error("notifications", "me/notifications/recent"))
                            } else {
                                Ok(sync_recent_fixture())
                            }
                        },
                        || {
                            notes_called.store(true, std::sync::atomic::Ordering::Relaxed);
                            async { Ok(sync_notes_fixture()) }
                        },
                    )
                    .await
                    .unwrap_err();
                    assert_eq!(
                        failure,
                        local_notice_failure("notification sync account changed")
                    );
                    assert!(!notes_called.load(std::sync::atomic::Ordering::Relaxed));
                }
            }
            let connection = rusqlite::Connection::open(&path).unwrap();
            let has_table: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='usrself_notifications_v2')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(!has_table, "换号后的 recent 不得落库");
        }
        let _ = std::fs::remove_file(path);
    }

    fn atomic_notice_test_path(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "vrcc-atomic-{label}-{}-{}.sqlite3",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[tokio::test]
    async fn sync_db_failure_rolls_back_only_its_source_batch() {
        for failing_id in ["vrcc_42", "vrcc_n_7"] {
            let path = atomic_notice_test_path(failing_id);
            {
                let db = DatabaseService::new(&path).unwrap();
                let owner = vrcx_0_core::OwnerId::new("usr_self");
                assert_eq!(
                    persist_notices(&db, &owner, &[item(1, None, Some("old"))], "sender"),
                    1
                );
                let connection = rusqlite::Connection::open(&path).unwrap();
                connection.execute_batch(&format!(
                    "CREATE TRIGGER fail_source_row BEFORE INSERT ON usrself_notifications_v2 \
                     WHEN NEW.id = '{failing_id}' BEGIN SELECT RAISE(ABORT, 'injected row failure'); END;"
                )).unwrap();
                let recent = serde_json::from_value(json!({"read":1,"items":[
                    {"id":41,"body":"first"},{"id":42,"body":"second"}
                ]}))
                .unwrap();
                let notes = Some(
                    serde_json::from_value(json!({"notes":[
                        {"id":6,"text":"first"},{"id":7,"text":"second"}
                    ]}))
                    .unwrap(),
                );
                let get_owner = || Some(owner.clone());
                let notes_called = std::sync::atomic::AtomicBool::new(false);
                let failure = sync_notice_sources(
                    NoticeSyncContext {
                        db: &db,
                        owner: &owner,
                        current_owner: &get_owner,
                        sender: "sender",
                    },
                    || async { Ok(recent) },
                    || {
                        notes_called.store(true, std::sync::atomic::Ordering::Relaxed);
                        async { Ok(notes) }
                    },
                )
                .await
                .unwrap_err();
                assert_eq!(failure.kind, VrccErrorKind::Other);
                assert_eq!(failure.layer, vrcx_0_vrcc_client::ErrorLayer::Client);
                assert_eq!(failure.need, None);
                assert!(failure.message.contains("injected row failure"));
                assert!(notes_called.load(std::sync::atomic::Ordering::Relaxed));
                let ids: Vec<String> = connection
                    .prepare("SELECT id FROM usrself_notifications_v2 ORDER BY id")
                    .unwrap()
                    .query_map([], |row| row.get(0))
                    .unwrap()
                    .collect::<Result<_, _>>()
                    .unwrap();
                let expected = if failing_id == "vrcc_42" {
                    vec!["vrcc_1", "vrcc_n_6", "vrcc_n_7"]
                } else {
                    vec!["vrcc_1", "vrcc_41", "vrcc_42"]
                };
                assert_eq!(ids, expected);
                let seen: i64 = connection
                    .query_row(
                        "SELECT seen FROM usrself_notifications_v2 WHERE id='vrcc_1'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(seen, i64::from(failing_id != "vrcc_42"));
            }
            let _ = std::fs::remove_file(path);
        }
    }

    #[test]
    fn poll_persistence_remains_best_effort_after_one_row_fails() {
        let path = atomic_notice_test_path("poll");
        {
            let db = DatabaseService::new(&path).unwrap();
            let owner = vrcx_0_core::OwnerId::new("usr_self");
            assert_eq!(
                persist_notices(&db, &owner, &[item(1, None, None)], "sender"),
                1
            );
            let connection = rusqlite::Connection::open(&path).unwrap();
            connection.execute_batch("CREATE TRIGGER fail_poll BEFORE INSERT ON usrself_notifications_v2 WHEN NEW.id='vrcc_3' BEGIN SELECT RAISE(ABORT, 'injected poll failure'); END;").unwrap();
            assert_eq!(
                persist_notices(
                    &db,
                    &owner,
                    &[
                        item(2, None, None),
                        item(3, None, None),
                        item(4, None, None)
                    ],
                    "sender"
                ),
                2
            );
            let ids: Vec<String> = connection
                .prepare("SELECT id FROM usrself_notifications_v2 ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(ids, ["vrcc_1", "vrcc_2", "vrcc_4"]);
        }
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn recent_cursor_failure_rolls_back_rows_and_cursor_only_keeps_numeric_namespace() {
        let path = atomic_notice_test_path("cursor");
        {
            let db = DatabaseService::new(&path).unwrap();
            let owner = vrcx_0_core::OwnerId::new("usr_self");
            assert_eq!(
                persist_notices(
                    &db,
                    &owner,
                    &[item(1, None, None), item(2, None, None)],
                    "sender"
                ),
                2
            );
            persist_notes(
                &db,
                &owner,
                &[note_at(1, None, None, None, Some(false))],
                "sender",
            )
            .unwrap();
            vrcx_0_outbound_adapters::upsert_vrcc_notice_row(&db, owner.as_str(), json!({
                "id":"vrcc_1bad", "createdAt":"2023-11-14T22:13:20.001Z", "type":"vrcc.notice", "source":"vrcc", "seen":false
            })).unwrap();
            let connection = rusqlite::Connection::open(&path).unwrap();
            connection.execute_batch("CREATE TRIGGER fail_cursor BEFORE UPDATE OF seen ON usrself_notifications_v2 WHEN NEW.id='vrcc_1' AND NEW.seen=1 BEGIN SELECT RAISE(ABORT, 'injected cursor failure'); END;").unwrap();
            let recent =
                serde_json::from_value(json!({"read":2,"items":[{"id":42,"body":"new"}]})).unwrap();
            assert!(persist_recent_notices(&db, &owner, &recent, "sender").is_err());
            let (count, seen): (i64, i64) = connection
                .query_row(
                    "SELECT COUNT(*), SUM(seen) FROM usrself_notifications_v2",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!((count, seen), (4, 0));
            connection
                .execute_batch("DROP TRIGGER fail_cursor;")
                .unwrap();
            let cursor_only = serde_json::from_value(json!({"read":1,"items":[]})).unwrap();
            assert_eq!(
                persist_recent_notices(&db, &owner, &cursor_only, "sender").unwrap(),
                0
            );
            let seen_ids: Vec<String> = connection
                .prepare("SELECT id FROM usrself_notifications_v2 WHERE seen=1 ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(seen_ids, ["vrcc_1"]);
        }
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn recent_real_shape_keeps_body_timestamp_title_and_server_read() {
        let recent: VrccRecentNotifications = serde_json::from_value(json!({
            "items": [
                {"id": 42, "kind": "invite", "title": "原标题", "body": "  原正文\n", "at": 1700000000000_i64, "url": "/match/inbox?star=8"},
                {"id": 43, "kind": "", "body": "未读", "at": 1700000000001_i64, "url": null}
            ],
            "read": 42
        })).unwrap();
        let row = recent_notice_row(&recent.items[0], recent.read, "fallback", "星遇同频");
        assert_eq!(row["id"], "vrcc_42");
        assert_eq!(row["type"], "vrcc.notice");
        assert_eq!(row["source"], "vrcc");
        assert_eq!(row["eventKind"], "invite");
        assert_eq!(row["message"], "  原正文\n");
        assert_eq!(row["createdAt"], "2023-11-14T22:13:20.000Z");
        assert!(row["details"]["vrcc"].get("kind").is_none());
        assert_eq!(row["details"]["vrcc"]["noticeId"], 42);
        assert_eq!(row["details"]["vrcc"]["title"], "原标题");
        assert_eq!(
            row["details"]["vrcc"]["url"],
            "https://vrcc.cc/match/inbox?star=8"
        );
        assert_eq!(row["seen"], true);
        let unread = recent_notice_row(&recent.items[1], recent.read, "x", "y");
        assert_eq!(unread["seen"], false);
        assert!(unread.get("eventKind").is_none());
        assert_eq!(
            recent_notice_row(&recent.items[0], None, "x", "y")["seen"],
            false
        );
        assert_ne!(
            row["id"],
            note_row(&note_at(42, None, None, None, None), "x", "y")["id"]
        );
    }

    #[test]
    fn recent_urls_are_restricted_to_safe_official_match_paths() {
        for safe in ["/match/inbox?star=8", "https://vrcc.cc/match/post/42"] {
            assert!(safe_recent_url(Some(safe)).is_some(), "{safe}");
        }
        for unsafe_url in [
            "//evil.test/match/x",
            "https://evil.test/match/x",
            "javascript:alert(1)",
            "file:///match/x",
            "http://vrcc.cc/match/x",
            "https://vrcc.cc:443/match/x",
            "https://vrcc.cc:444/match/x",
            "https://u:p@vrcc.cc/match/x",
            "/match/../../evil",
            "/match/\\evil",
            "/match/\nx",
            "https://vrcc.cc.evil/match/x",
        ] {
            assert!(safe_recent_url(Some(unsafe_url)).is_none(), "{unsafe_url}");
        }
        assert!(safe_recent_url(None).is_none());
    }

    #[test]
    fn notice_owner_check_rejects_account_switch_and_logout() {
        let owner = Some(vrcx_0_core::OwnerId::new("usr_first"));
        assert!(ensure_notice_owner(&owner, &owner).is_ok());
        assert!(ensure_notice_owner(&owner, &None).is_err());
        assert!(
            ensure_notice_owner(&owner, &Some(vrcx_0_core::OwnerId::new("usr_second"))).is_err()
        );
        assert!(ensure_notice_owner(&None, &None).is_ok());
        assert!(ensure_notice_owner(&None, &owner).is_err());
    }

    #[test]
    fn alternating_recent_and_poll_keep_event_kinds_and_separate_notes() {
        let path = atomic_notice_test_path("recent-poll");
        {
            let db = DatabaseService::new(&path).unwrap();
            let owner = vrcx_0_core::OwnerId::new("usr_self");
            let recent: VrccRecentNotifications =
                serde_json::from_value(json!({"read":42,"items":[
                    {"id":42,"kind":"cross","body":"正文","at":1700000000000_i64,"url":"/match/inbox"},
                    {"id":43,"body":"另一条"}
                ]}))
                .unwrap();
            let poll: VrccNotificationItem = serde_json::from_value(json!({
                "id":43,"kind":" Future.Poll ","body":"另一条","at":1700000000000_i64
            }))
            .unwrap();
            assert_eq!(persist_notices(&db, &owner, &[poll], "sender"), 1);
            assert_eq!(
                persist_notes(
                    &db,
                    &owner,
                    &[note_at(42, Some("link"), Some("note"), None, Some(false))],
                    "sender"
                )
                .unwrap(),
                1
            );
            assert_eq!(
                persist_recent_notices(&db, &owner, &recent, "sender").unwrap(),
                2
            );
            assert_eq!(
                persist_notices(&db, &owner, &[item(42, None, Some("正文"))], "sender"),
                1
            );
            // Re-syncing an unread server row must not clear a previously seen note.
            persist_notes(
                &db,
                &owner,
                &[note_at(42, Some("link"), Some("note"), None, Some(true))],
                "sender",
            )
            .unwrap();
            persist_notes(
                &db,
                &owner,
                &[note_at(42, Some("link"), Some("note"), None, Some(false))],
                "sender",
            )
            .unwrap();
            let connection = rusqlite::Connection::open(&path).unwrap();
            let mut statement = connection
                .prepare(
                    "SELECT id, seen, details, created_at_ms, event_kind \
                     FROM usrself_notifications_v2 ORDER BY id",
                )
                .unwrap();
            let rows: Vec<(String, i64, String, i64, Option<String>)> = statement
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                })
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(rows.len(), 3);
            let (id, seen, details, created_at_ms, event_kind) = &rows[0];
            assert_eq!(id, "vrcc_42");
            assert_eq!(*seen, 1);
            assert_eq!(*created_at_ms, 1_700_000_000_000_i64);
            assert_eq!(event_kind.as_deref(), Some("cross"));
            let details: serde_json::Value = serde_json::from_str(details).unwrap();
            assert_eq!(details["vrcc"]["url"], "https://vrcc.cc/match/inbox");
            assert_eq!(rows[1].0, "vrcc_43");
            assert_eq!(rows[1].4.as_deref(), Some("Future.Poll"));
            assert_eq!(rows[2].0, "vrcc_n_42");
            assert_eq!(rows[2].1, 1);
            assert_eq!(rows[2].4.as_deref(), Some("link"));
            assert!(persist_recent_notices(
                &db,
                &vrcx_0_core::OwnerId::new("invalid!"),
                &recent,
                "sender"
            )
            .is_err());
        }
        let _ = std::fs::remove_file(path);
    }

    fn item(id: i64, title: Option<&str>, body: Option<&str>) -> VrccNotificationItem {
        VrccNotificationItem {
            id,
            title: title.map(str::to_string),
            body: body.map(str::to_string),
            at: Some(1_700_000_000_000),
            kind: None,
        }
    }

    #[test]
    fn every_new_notice_is_selected_in_order() {
        let items = vec![item(41, Some("a"), None), item(42, Some("b"), None)];
        let selection = select_notices_to_notify(&items, 10, "星遇同频");
        assert_eq!(
            selection.notices.iter().map(|n| n.id).collect::<Vec<_>>(),
            vec![41, 42]
        );
        assert_eq!(selection.skipped, 0);
    }

    #[test]
    fn nothing_new_selects_nothing() {
        let selection = select_notices_to_notify(&[], 3, "星遇同频");
        assert!(selection.notices.is_empty());
        assert_eq!(selection.skipped, 0);
    }

    #[test]
    fn over_the_limit_keeps_the_newest_and_counts_the_rest() {
        let items = (1..=5).map(|id| item(id, None, None)).collect::<Vec<_>>();
        let selection = select_notices_to_notify(&items, 3, "星遇同频");
        // 弹最新的三条，按时间顺序。
        assert_eq!(
            selection.notices.iter().map(|n| n.id).collect::<Vec<_>>(),
            vec![3, 4, 5]
        );
        assert_eq!(selection.skipped, 2);
    }

    #[test]
    fn blank_title_falls_back_so_no_notification_is_titleless() {
        let items = vec![item(1, Some("   "), Some("body"))];
        let selection = select_notices_to_notify(&items, 10, "星遇同频");
        assert_eq!(selection.notices[0].title, "星遇同频");
    }

    #[test]
    fn keeps_the_body_verbatim() {
        let items = vec![item(1, Some("标题"), Some("正文内容"))];
        let selection = select_notices_to_notify(&items, 10, "星遇同频");
        assert_eq!(selection.notices[0].body.as_deref(), Some("正文内容"));
    }

    #[test]
    fn jitter_stays_below_the_span() {
        // 抖动必须是 0..span，否则会在基准间隔之外多等一截。
        let span = Duration::from_secs(20);
        for _ in 0..200 {
            assert!(jitter_millis(&span) < 20_000);
        }
        // 极小 span 不能返回 0 以外的值（除零保护）。
        assert_eq!(jitter_millis(&Duration::from_millis(0)), 0);
    }

    #[test]
    fn unread_refresh_follows_its_own_cadence() {
        // 第一轮必须问一次，否则角标和腕表没有初始值。
        assert!(unread_refresh_due(true, 0, None));
        // 刚问过、也没有新提醒：不问。
        assert!(!unread_refresh_due(false, 0, Some(Duration::from_secs(90))));
        // 到点就问（等号的边界也要算）。
        assert!(unread_refresh_due(
            false,
            0,
            Some(DesktopVrccRuntime::UNREAD_REFRESH_EVERY)
        ));
        // 有新提醒时立刻问，不必等满间隔。
        assert!(unread_refresh_due(false, 1, Some(Duration::from_secs(1))));
        // 计时器还没设过（任务刚起来、或刚换号）：宁可多问一次。
        assert!(unread_refresh_due(false, 0, None));
    }

    #[test]
    fn unread_cadence_leaves_room_in_the_daily_budget() {
        // 官方给的额度是每个授权每天 1500 次（`me/unread` 单独一份）。这条
        // 断言是给「后来的我把间隔改回 60 秒」准备的：60 秒一轮要 1440 次，
        // 一天的额度刚好被后台轮询吃光，页面刷新和玩家操作就没了。
        //
        // 钉住的是「至少留一半」——不是精确值，改间隔只要还在这条线内，
        // 不必为了这个测试去改数字。
        const DAILY_BUDGET: u64 = 1_500;
        let per_day = 86_400 / DesktopVrccRuntime::UNREAD_REFRESH_EVERY.as_secs();
        assert!(
            per_day * 2 <= DAILY_BUDGET,
            "unread cadence would use {per_day} of {DAILY_BUDGET} per day, leaving no headroom"
        );
    }

    // -- 通知投递：包装成活动对象、点哪里 --------------------------------

    /// 每条提醒都要包装成星遇自己的 `ActivityKind::VrccNotice`。
    ///
    /// 不再是 `External`：那个 kind 和 VRChat 的 `Event` 共用一条 catalog 行，
    /// 玩家没法只关掉星遇的提醒。渲染仍用 `literal_body` 原样照抄正文。
    #[test]
    fn notices_are_wrapped_as_external_activity() {
        use vrcx_0_contracts::activity::ActivityKind;

        let delivery = external_notice_delivery(&NoticeToNotify {
            id: 42,
            title: "星遇同频".to_string(),
            body: Some("有人回复了你".to_string()),
        });

        assert_eq!(delivery.entry.kind, ActivityKind::VrccNotice);
        // 大类来自 catalog，宿主里没有第二份真相源。
        assert_eq!(
            delivery.entry.category,
            vrcx_0_application_activity::ActivityCategory::ExternalSource
        );
        assert_eq!(delivery.entry.source_id, "vrcc:42");
        // 桌面和 VR 都要发：站外提醒不该因为「VRChat 没开」被丢掉。
        assert!(delivery.desktop);
        assert!(delivery.vr);
        // 正文原样保留，不做任何替换。
        assert_eq!(
            delivery.entry.content.body,
            vrcx_0_application_activity::ActivityText::literal("有人回复了你")
        );
        // 标题是对方的**服务名**（官方译名），走语言目录、渲染期按界面语言取。
        assert_eq!(
            delivery.entry.content.title,
            vrcx_0_application_activity::ActivityText::message(
                vrcx_0_i18n::OverlayMessage::vrcc_title()
            )
        );
        // 星遇同频的提醒没有 VRChat 用户/世界 ID，别伪造一个。
        assert!(delivery.entry.actor_user_id.is_empty());
        assert!(delivery.entry.actor_display_name.is_empty());
    }

    /// 正文缺失时不能崩，也不能塞进 `"None"` 这种字符串。
    #[test]
    fn a_notice_without_body_wraps_as_empty_text() {
        let delivery = external_notice_delivery(&NoticeToNotify {
            id: 7,
            title: "星遇同频".to_string(),
            body: None,
        });
        assert_eq!(
            delivery.entry.content.body,
            vrcx_0_application_activity::ActivityText::literal("")
        );
    }

    /// 有 owner 时每条都带「打开星遇同频」的落点。
    ///
    /// **这不只是点击跳转**：`TauriDesktopNotifier` 只有在 action 为 `Some`
    /// 时才走 winrt 那条分支，而只有那条分支会把图标真的写进 toast
    /// （`notify_rust::Notification::icon()` 在 Windows 上是空操作）。
    #[test]
    fn every_notice_gets_an_open_vrcc_action() {
        let owner = vrcx_0_core::OwnerId::new("usr_00000000-0000-0000-0000-000000000001");
        let notices = vec![
            NoticeToNotify {
                id: 1,
                title: "a".to_string(),
                body: None,
            },
            NoticeToNotify {
                id: 2,
                title: "b".to_string(),
                body: None,
            },
        ];
        let planned = plan_notice_deliveries(&notices, Some(&owner));
        assert_eq!(planned.len(), 2);
        for (notice, action) in &planned {
            let action = action.as_ref().expect("action must be present");
            assert_eq!(action.owner_user_id, owner);
            assert_eq!(
                action.target,
                crate::notification::DesktopNotificationTarget::OpenVrcc {
                    notice_id: Some(notice.id.to_string()),
                }
            );
        }
    }

    /// 没有 owner（未登录）时不给落点：点了也没地方去。
    #[test]
    fn no_owner_means_no_action() {
        let notices = vec![NoticeToNotify {
            id: 1,
            title: "a".to_string(),
            body: None,
        }];
        let planned = plan_notice_deliveries(&notices, None);
        assert_eq!(planned.len(), 1);
        assert!(planned[0].1.is_none());
    }

    // -- 跨轮次行为：轮流跑多遍会发生什么 --------------------------------

    /// 同一条提醒在跨轮次之间只该被选中一次。
    ///
    /// 服务端游标长期不动时，只靠它判断会让同一条提醒每轮重弹一次——实测
    /// 出现过几十次。这里钉住的是本地那一层去重。
    #[test]
    fn a_notice_is_selected_once_across_rounds() {
        let notified = NotifiedIds::default();
        let items = vec![item(1, Some("t"), Some("b"))];

        let first: Vec<_> = notified
            .take_new(
                select_notices_to_notify(&items, MAX_NOTIFIED_PER_POLL, "星遇同频")
                    .notices
                    .iter()
                    .map(|n| n.id),
            )
            .into_iter()
            .collect();
        assert_eq!(first, vec![1]);

        // 服务端又给了一遍同一条。
        let second: Vec<_> = notified
            .take_new(
                select_notices_to_notify(&items, MAX_NOTIFIED_PER_POLL, "星遇同频")
                    .notices
                    .iter()
                    .map(|n| n.id),
            )
            .into_iter()
            .collect();
        assert!(second.is_empty(), "同一提醒不该弹第二次");
    }

    // -- event_to_emit：要不要通知前端 ------------------------------------

    #[test]
    fn changed_outcome_emits_the_notices_event() {
        let outcome = PollOutcome {
            fresh: 1,
            toast_attempted: 1,
            unread: Some(3),
            changed: true,
            ..PollOutcome::default()
        };
        assert_eq!(outcome.event_to_emit(), Some(VRCC_NOTICES_CHANGED_EVENT));
    }

    #[test]
    fn unchanged_outcome_emits_nothing() {
        // 没有变化时绝不能发事件：否则前端每轮都白刷新一次。
        let outcome = PollOutcome::default();
        assert_eq!(outcome.event_to_emit(), None);
    }

    /// 事件名必须和前端订阅的一致，否则前端永远收不到。
    ///
    /// 这条钉的是跨语言契约：Rust 侧常量改名而前端没跟上时，编译和类型检查
    /// 都不会报错，只会表现为「界面不刷新」，极难定位。
    #[test]
    fn event_names_match_the_frontend_contract() {
        assert_eq!(VRCC_NOTICES_CHANGED_EVENT, "vrccNoticesChanged");
        assert_eq!(VRCC_CONNECTION_CHANGED_EVENT, "vrccConnectionChanged");
    }

    // -- 通知中心那一行 ---------------------------------------------------

    /// 每条星遇通知写入持久层的固定字段。`eventKind` 仅在上游给出时写入。
    const NOTICE_ROW_COLUMNS: [&str; 17] = [
        "id",
        "createdAt",
        "updatedAt",
        "expiresAt",
        "type",
        "source",
        "link",
        "linkText",
        "title",
        "message",
        "imageUrl",
        "seen",
        "senderUserId",
        "senderUsername",
        "data",
        "responses",
        "details",
    ];

    /// 旧版轮询响应没有 `kind`，行只包含固定字段。
    #[test]
    fn a_row_produces_exactly_the_columns_the_table_expects() {
        let row = notice_row(
            &notice_at(1, Some("标题"), Some("正文"), Some(1_700_000_000_000)),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        let produced: std::collections::BTreeSet<&str> = row
            .as_object()
            .expect("通知中心那一行必须是一个 JSON 对象")
            .keys()
            .map(String::as_str)
            .collect();
        let expected: std::collections::BTreeSet<&str> =
            NOTICE_ROW_COLUMNS.iter().copied().collect();

        let missing: Vec<_> = expected.difference(&produced).collect();
        let unexpected: Vec<_> = produced.difference(&expected).collect();
        assert!(
            missing.is_empty() && unexpected.is_empty(),
            "列名漂移——缺失 {missing:?}，多出 {unexpected:?}。\
             拼错的键不会报错，只会让那一列静默写空。"
        );
    }

    fn notice_at(
        id: i64,
        title: Option<&str>,
        body: Option<&str>,
        at: Option<i64>,
    ) -> VrccNotificationItem {
        VrccNotificationItem {
            id,
            title: title.map(str::to_string),
            body: body.map(str::to_string),
            at,
            kind: None,
        }
    }

    fn note_at(
        id: i64,
        kind: Option<&str>,
        text: Option<&str>,
        at: Option<i64>,
        seen: Option<bool>,
    ) -> vrcx_0_contracts::vrcc::VrccNote {
        vrcx_0_contracts::vrcc::VrccNote {
            id,
            kind: kind.map(str::to_string),
            text: text.map(str::to_string),
            at,
            seen,
            post: None,
            world: None,
        }
    }

    /// 缺少 `kind` 的 notes 行也只包含固定字段。
    #[test]
    fn a_note_row_produces_exactly_the_same_columns() {
        let row = note_row(
            &note_at(
                7,
                None,
                Some("有颗星连了你"),
                Some(1_700_000_000_000),
                Some(true),
            ),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        let produced: std::collections::BTreeSet<&str> = row
            .as_object()
            .expect("通知中心那一行必须是一个 JSON 对象")
            .keys()
            .map(String::as_str)
            .collect();
        let expected: std::collections::BTreeSet<&str> =
            NOTICE_ROW_COLUMNS.iter().copied().collect();
        assert_eq!(produced, expected);
    }

    /// notes 与提醒是**两个互不相干的编号空间**，不能撞 id。
    #[test]
    fn a_note_row_lands_in_its_own_id_space() {
        let row = note_row(
            &note_at(42, None, None, None, None),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        assert_eq!(row["id"], json!("vrcc_n_42"));
        // `vrcc_n_` 之后必须是纯数字：已读回标靠 `CAST(substr(...) AS INTEGER)`。
        assert_eq!(
            row["id"].as_str().unwrap().trim_start_matches("vrcc_n_"),
            "42"
        );
        // 同编号的提醒行落在另一个空间，不会被合并掉。
        assert_ne!(
            row["id"],
            notice_row(&notice_at(42, None, None, None), "x", "y")["id"]
        );
    }

    /// notes 保留服务端的 `seen` 和原始事件种类。
    #[test]
    fn a_note_row_trusts_the_server_seen_flag_and_keeps_the_kind() {
        let note = serde_json::from_value(json!({
            "id": 3, "kind": " Future.Note ", "text": "给它打个分吧", "seen": true,
            "post": 77, "world": "wrld_abc"
        }))
        .unwrap();
        let row = note_row(&note, "2026-01-01T00:00:00.000Z", "星遇同频");
        assert_eq!(row["seen"], json!(true));
        assert_eq!(row["type"], "vrcc.notice");
        assert_eq!(row["source"], "vrcc");
        assert_eq!(row["eventKind"], " Future.Note ");
        assert_eq!(
            row["details"]["vrcc"],
            json!({"noteId": 3, "post": 77, "world": "wrld_abc"})
        );

        // 老服务器没有 `seen`：按未读处理，不要猜成读过。
        let unknown = note_row(
            &note_at(4, None, None, None, None),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        assert_eq!(unknown["seen"], json!(false));
    }

    /// 落点：地图提醒落到世界卡片，星友圈落到星遇页，其余落提醒页。
    #[test]
    fn a_note_link_points_at_what_it_talks_about() {
        let mut map_note = note_at(1, Some("map"), None, None, None);
        map_note.world = Some("wrld_abc".into());
        assert_eq!(note_link(&map_note), "vrcc:map:wrld_abc");

        let mut post_note = note_at(2, Some("yq"), None, None, None);
        post_note.post = Some(77);
        assert_eq!(note_link(&post_note), "vrcc:post:77");

        // 脏值不拼落点：没有 `wrld_` 前缀就当它没有。
        let mut dirty = note_at(3, Some("map"), None, None, None);
        dirty.world = Some("nonsense".into());
        assert_eq!(note_link(&dirty), "vrcc:notifications");

        assert_eq!(
            note_link(&note_at(4, Some("link"), None, None, None)),
            "vrcc:notifications"
        );
    }

    /// 行 id 必须能解析回提醒编号：点通知时要靠它定位到具体一条。
    #[test]
    fn a_row_is_addressed_by_the_notice_number() {
        let row = notice_row(
            &notice_at(42, Some("t"), None, None),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        let id = row["id"].as_str().unwrap();
        assert_eq!(id, "vrcc_42");
        assert_eq!(
            id.strip_prefix(DesktopVrccRuntime::NOTICE_ROW_ID_PREFIX)
                .unwrap()
                .parse::<i64>()
                .unwrap(),
            42
        );
    }

    /// 落库时必须还是未读，否则红点永远不会出现。
    #[test]
    fn a_row_stays_unread_and_never_expires() {
        let row = notice_row(
            &notice_at(1, Some("t"), Some("b"), None),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        assert_eq!(row["seen"], json!(false));
        // 空串 = 不过期。写成日期会让历史行在几天后从列表里消失。
        assert_eq!(row["expiresAt"], json!(""));
    }

    /// 点击落点写在 `link` 上：提醒没有 VRChat 用户可跳，`senderUserId` 留空。
    #[test]
    fn a_row_carries_the_link_the_frontend_dispatches_on() {
        let row = notice_row(
            &notice_at(7, None, None, None),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        assert_eq!(row["link"], json!("vrcc:notifications"));
        assert_eq!(row["type"], json!("vrcc.notice"));
        assert_eq!(row["senderUserId"], json!(""));
    }

    /// `at` 是毫秒时间戳，列里要的是 RFC3339。
    #[test]
    fn a_row_renders_the_timestamp_as_rfc3339() {
        let row = notice_row(
            &notice_at(1, None, Some("b"), Some(1_700_000_000_000)),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        assert_eq!(row["createdAt"], json!("2023-11-14T22:13:20.000Z"));
        assert_eq!(row["updatedAt"], row["createdAt"]);
    }

    /// 提醒没带 `at` 时退回调用方给的时间，而不是写一个空 `created_at`
    /// ——空值会让这一行在排序里垫底。
    #[test]
    fn a_row_without_a_timestamp_falls_back() {
        let row = notice_row(
            &notice_at(1, None, None, None),
            "2026-01-01T00:00:00.000Z",
            "星遇同频",
        );
        assert_eq!(row["createdAt"], json!("2026-01-01T00:00:00.000Z"));
    }

    /// 正文一栏只放正文，标题单独走 `title` 列。
    ///
    /// 抽屉行会把 `title` 与 `message` 再拼一次；早先把标题拼进正文、又让
    /// `title` 与发送者同名，于是同一条提醒在抽屉里显示成「星遇同频 星遇同频
    /// …」。这条测试钉住「两者不重复」。
    #[test]
    fn a_row_keeps_the_title_and_the_body_apart() {
        let both = notice_row(
            &notice_at(1, Some("标题"), Some("正文"), None),
            "",
            "星遇同频",
        );
        // 正文只有正文，不含标题。
        assert_eq!(both["message"], json!("正文"));
        assert_eq!(both["title"], json!("星遇同频"));

        let title_only = notice_row(&notice_at(1, Some("标题"), None, None), "", "星遇同频");
        assert_eq!(title_only["message"], json!("标题"));

        let body_only = notice_row(&notice_at(1, None, Some("正文"), None), "", "星遇同频");
        assert_eq!(body_only["message"], json!("正文"));

        // 都为空时至少不要留下 " " 这种只有空白的一栏。
        let neither = notice_row(&notice_at(1, Some("  "), None, None), "", "星遇同频");
        assert_eq!(neither["message"], json!(""));
    }

    /// 标题与正文不会在抽屉里重复：`getNotificationMessage` 拼的是
    /// `title + message`，所以两者不能有相同内容。
    #[test]
    fn a_row_does_not_repeat_the_sender_in_the_body() {
        let row = notice_row(
            &notice_at(1, Some("星遇同频"), Some("有人连向了你"), None),
            "",
            "星遇同频",
        );
        let title = row["title"].as_str().unwrap_or_default();
        let message = row["message"].as_str().unwrap_or_default();
        assert_eq!(title, "星遇同频");
        assert_eq!(message, "有人连向了你");
        // 抽屉拼起来是「星遇同频 有人连向了你」，服务名只出现一次。
        assert!(!message.contains(title));
    }

    // -- 服务名：官方译名按语言取 ----------------------------------------

    /// 服务名走原生语言目录的 `vrcc.title`。
    ///
    /// 星遇同频官方给了三个译名：中文「星遇同频」、英文「Orbitune」、日文「ほしあい」。
    /// 繁体沿用繁中写法，其余语言回落英文官方名——这条钉住的是「别再写成
    /// Xingyu Tongpin 那种拼音占位」。
    #[test]
    fn the_service_name_follows_the_interface_language() {
        use vrcx_0_i18n::{text, OverlayMessageKey};

        for (language, expected) in [
            ("zh-CN", "星遇同频"),
            ("zh-TW", "星遇同頻"),
            ("ja", "ほしあい"),
            ("en", "Orbitune"),
            ("ko", "Orbitune"),
            ("de", "Orbitune"),
        ] {
            assert_eq!(
                text(language, OverlayMessageKey::VrccTitle),
                expected,
                "service name for {language}"
            );
        }
    }
}
