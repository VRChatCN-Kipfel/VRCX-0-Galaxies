// SPDX-License-Identifier: MPL-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    connection: vi.fn(),
    unread: vi.fn()
}));

vi.mock('@/platform/tauri/bindings', () => ({
    commands: {
        appVrccConnection: mocks.connection,
        appVrccUnread: mocks.unread
    }
}));

import { useVrccUnreadStore } from '@/state/vrccUnreadStore';

import { refreshVrccUnreadBadge } from './vrccUnreadBadge';

const connected = { connected: true, star: 77 };

beforeEach(() => {
    vi.clearAllMocks();
    useVrccUnreadStore.getState().reset();
});

describe('refreshVrccUnreadBadge', () => {
    it('只读后端缓存，不为一个角标多发一次 me/unread', async () => {
        mocks.connection.mockResolvedValue(connected);
        mocks.unread.mockResolvedValue({
            inbox: 1,
            cross: 2,
            chats: 3,
            notes: 4
        });

        await refreshVrccUnreadBadge();

        // 参数是 false：读后台轮询留下的那一份。
        expect(mocks.unread).toHaveBeenCalledWith(false);
        const state = useVrccUnreadStore.getState();
        expect(state.connected).toBe(true);
        expect(state.unreadTotal).toBe(10);
    });

    it('未连接时清零，不留上一个账号的数字', async () => {
        useVrccUnreadStore.getState().setConnected(true);
        useVrccUnreadStore.getState().setUnreadTotal(7);
        mocks.connection.mockResolvedValue({ connected: false });

        await refreshVrccUnreadBadge();

        expect(useVrccUnreadStore.getState().unreadTotal).toBe(0);
        expect(useVrccUnreadStore.getState().connected).toBe(false);
        // 没连上就不该去问未读数。
        expect(mocks.unread).not.toHaveBeenCalled();
    });

    it('旧服务器没有 me/unread 时保持原值，不写一个和页面不一致的 0', async () => {
        // 页面那份角标带 recent 兜底，这个没有：写 0 会让两处显示不同数字，
        // 而 0 还是个「确实没有未读」的断言。
        useVrccUnreadStore.getState().setConnected(true);
        useVrccUnreadStore.getState().setUnreadTotal(5);
        mocks.connection.mockResolvedValue(connected);
        mocks.unread.mockResolvedValue(null);

        await refreshVrccUnreadBadge();

        expect(useVrccUnreadStore.getState().unreadTotal).toBe(5);
    });
});
