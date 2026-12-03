import {
    prefetchVrccWorldCovers,
    readVrccWorldCovers
} from './vrccMapRepository';

const MAX_CACHED_COVERS = 128;
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map<string, { url: string; at: number }>();
type Listener = (url: string) => void;
const subscribers = new Map<string, Set<Listener>>();
const queued = new Set<string>();
let running = false;
let active: { worldId: string; controller: AbortController } | null = null;

function publish(worldId: string, url: string) {
    if (url) {
        cache.delete(worldId);
        cache.set(worldId, { url, at: Date.now() });
        while (cache.size > MAX_CACHED_COVERS)
            cache.delete(cache.keys().next().value!);
    }
    subscribers.get(worldId)?.forEach((listener) => listener(url));
}

/** 所有可见通知共用一个队列；复用地图榜缓存读取与补全，单并发且请求间隔500ms。 */
async function drain() {
    if (running) return;
    running = true;
    try {
        while (queued.size) {
            const worldId = queued.values().next().value!;
            queued.delete(worldId);
            if (!subscribers.has(worldId)) continue;
            const controller = new AbortController();
            active = { worldId, controller };
            const cached = (await readVrccWorldCovers([worldId]))[worldId];
            if (!subscribers.has(worldId)) continue;
            if (cached) {
                publish(worldId, cached);
                continue;
            }
            // IPC请求已经发出后不能撤回；取消信号阻止后续任务和迟到显示。
            await prefetchVrccWorldCovers([worldId], {
                signal: controller.signal
            });
            if (controller.signal.aborted || !subscribers.has(worldId))
                continue;
            publish(
                worldId,
                (await readVrccWorldCovers([worldId]))[worldId] ?? ''
            );
        }
    } finally {
        active = null;
        running = false;
    }
}

/** 只在行可见时订阅。最后一个订阅退出即取消该世界的排队任务。 */
export function subscribeVisibleWorldCover(
    worldId: string,
    listener: Listener
): () => void {
    if (!/^wrld_[^\s:]+$/.test(worldId)) return () => undefined;
    let listeners = subscribers.get(worldId);
    if (!listeners) {
        listeners = new Set();
        subscribers.set(worldId, listeners);
    }
    listeners.add(listener);
    const cached = cache.get(worldId);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) listener(cached.url);
    else {
        cache.delete(worldId);
        if (active?.worldId !== worldId || active.controller.signal.aborted)
            queued.add(worldId);
        void drain();
    }
    return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        subscribers.delete(worldId);
        queued.delete(worldId);
        if (active?.worldId === worldId) active.controller.abort();
    };
}
