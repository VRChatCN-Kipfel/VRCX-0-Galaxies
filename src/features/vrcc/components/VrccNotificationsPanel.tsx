// SPDX-License-Identifier: MPL-2.0

// 旧面板已移除；保留共享链接函数，直到所有调用与测试安全迁移。
const SITE = 'https://vrcc.cc';

/**
 * 站点**应用界面**的入口。
 *
 * 和 `SITE` 不是一回事：`SITE` 是拼路径用的域名基址（例如
 * `${SITE}/maps/${world}`），而这里要的是「把人送到星遇同频」的地址。
 * `vrcc.cc` 根路径不是应用本身，`/match` 才是——官方文档里所有指向玩家
 * 界面的地址（连接页、星卡、地图榜）都挂在 `/match/?...` 下面。
 */
const SITE_APP = `${SITE}/match`;

/**
 * 把官方给的地址拼成完整链接，并且**只接受 `https://vrcc.cc`**。
 *
 * - 相对路径（如 `/match/?tab=inbox`）接在站点基址后面；
 * - 绝对地址必须是 `https://vrcc.cc/…`，其余一律回落到应用界面：
 *   `app__open_link` 只校验协议、不校验域名，而 `map.page`、
 *   `verificationUriComplete` 这些字段又不在契约里，不能假定它们可信。
 *
 * 没有 url 时回退到应用界面而不是站点根：那才是玩家能继续操作的地方。
 */
export function toAbsolute(url: string): string {
    const trimmed = url.trim();
    if (!trimmed) return SITE_APP;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        try {
            const parsed = new URL(trimmed);
            if (parsed.protocol === 'https:' && parsed.hostname === 'vrcc.cc') {
                return parsed.toString();
            }
        } catch {
            // 不是合法 URL：按不可信地址处理，回落到应用界面。
        }
        return SITE_APP;
    }
    return `${SITE}${trimmed.startsWith('/') ? '' : '/'}${trimmed}`;
}
