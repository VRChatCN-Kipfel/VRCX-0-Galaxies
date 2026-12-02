import {
    commands,
    type HttpApiExecuteResponse,
    type NotificationDiagnosticsQueryOutput,
    type NotificationListItemOutput,
    type NotificationListQueryInput,
    type NotificationPendingQueryOutput,
    type RequestInviteRequest,
    type VrchatBoopInput,
    type VrchatRequestInvitePhotoSendInput,
    type VrchatRequestInviteSendInput
} from '@/platform/tauri/bindings';
import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';
import { isRecord } from '@/shared/utils/record';

import configRepository from './configRepository';
import { unwrapVrchatResponse } from './vrchatRequest';

type NotificationDetails = Record<string, unknown> & {
    displayLocation?: string;
    emojiId?: unknown;
    inventoryItemId?: unknown;
    groupId?: string;
    groupName?: string;
    imageUrl?: string;
    inviteMessage?: string;
    requestMessage?: string;
    responseMessage?: string;
    senderDisplayName?: string;
    worldId?: string;
    worldName?: string;
};
type NotificationData = Record<string, unknown> & {
    announcementTitle?: string;
    groupId?: string;
    groupName?: string;
    senderDisplayName?: string;
};
export type NotificationResponse = Record<string, unknown> & {
    data?: unknown;
    icon?: string;
    text?: string;
    textKey?: string;
    type?: string;
};
type NotificationListRow = Omit<
    NotificationListItemOutput,
    'details' | 'data' | 'responses'
> & {
    details: NotificationDetails;
    data: NotificationData;
    responses: NotificationResponse[];
};
export type NotificationRow = Omit<
    Partial<NotificationListRow>,
    'createdAt' | 'created_at' | 'updatedAt' | 'expiresAt'
> &
    Record<string, unknown> & {
        createdAt?: string | number | null;
        created_at?: string | number | null;
        updatedAt?: string | number | null;
        expiresAt?: string | null;
        displayLocation?: string;
        groupName?: string;
        senderDisplayName?: string;
        senderUserIcon?: string;
        worldName?: string;
    };

type NotificationRecord = NotificationRow;

/**
 * 向前翻页的复合游标：上一页最后一行的 `(created_at, id)`。
 *
 * 两段必须一起给。只用时间的话，同一毫秒里的多行会在页边界上整秒跳过或
 * 整秒重来一遍——`notification_list_query` 的排序键正是这两列。
 */
export type NotificationCursor = {
    createdAt: string;
    id: string;
};

interface NotificationUserOptions {
    userId?: string;
}

interface NotificationActionOptions {
    imageData?: string;
    receiverUserId?: string;
    userId?: string;
    emojiId?: string;
    inventoryItemId?: string;
    params?: RequestInviteRequest;
}

export const NOTIFICATION_TYPES = Object.freeze([
    'requestInvite',
    'invite',
    'requestInviteResponse',
    'inviteResponse',
    'invite.instance.contentGated',
    'friendRequest',
    'ignoredFriendRequest',
    'message',
    'boop',
    'event.announcement',
    'groupChange',
    'group.announcement',
    'group.event.created',
    'group.event.starting',
    'group.post',
    'group.informative',
    'group.invite',
    'group.joinRequest',
    'group.transfer',
    'group.queueReady',
    'moderation.warning.group',
    'moderation.report.closed',
    'moderation.contentrestriction',
    'moderation.notice',
    'moderation.sanction',
    'votetokick',
    'instance.closed',
    'economy.alert',
    'economy.received.gift',
    'badge.earned',
    'vrcplus.gift',
    'avatarreview.success',
    'avatarreview.failure',
    'promo.redeem',
    'twitchdrop.fulfilled',
    'text.adventure',
    // 行类型来自 Rust source contract；未知 kind 在后端回退通用提醒。
    VRCC_NOTIFICATION_SOURCE.noticeType,
    VRCC_NOTIFICATION_SOURCE.noteTypes.link,
    VRCC_NOTIFICATION_SOURCE.noteTypes.mutual,
    VRCC_NOTIFICATION_SOURCE.noteTypes.gift,
    VRCC_NOTIFICATION_SOURCE.noteTypes.invite,
    VRCC_NOTIFICATION_SOURCE.noteTypes.yq,
    VRCC_NOTIFICATION_SOURCE.noteTypes.map,
    VRCC_NOTIFICATION_SOURCE.noteTypes.about
]);

function normalizeUserId(value?: string | null): string {
    return value?.trim() ?? '';
}

function normalizeNotificationFilters(filters: readonly string[]): string[] {
    return filters.map((value) => value.trim()).filter(Boolean);
}

function normalizeNotificationLimit(value: number, fallback: number): number {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function normalizeNotificationObject(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {};
}

function normalizeNotificationResponses(
    value: unknown
): NotificationResponse[] {
    return Array.isArray(value)
        ? value.filter(isRecord).map((response) => ({ ...response }))
        : [];
}

function normalizeNotificationListRow(
    row: NotificationListItemOutput
): NotificationListRow {
    return {
        ...row,
        details: normalizeNotificationObject(row.details),
        data: normalizeNotificationObject(row.data),
        responses: normalizeNotificationResponses(row.responses)
    };
}

function unwrapVrchatNotificationResponse<TJson = NotificationRecord>(
    response: HttpApiExecuteResponse,
    path: string
) {
    return unwrapVrchatResponse<TJson>(response, path, {
        fallbackMessage: 'VRChat notification request failed'
    });
}

async function queryNotifications({
    userId,
    search = '',
    source = '',
    filters = [],
    before,
    after,
    limit: requestedLimit
}: NotificationUserOptions & {
    search?: string;
    source?: '' | 'vrchat' | 'vrcc';
    filters?: string[];
    /** 向前翻页：上一页最后一行的游标。不给就是第一页（最新）。 */
    before?: NotificationCursor;
    /** 紧邻的新页：SQL按ASC取LIMIT后返回DESC；不可与before同时使用。 */
    after?: NotificationCursor;
    /** 每页几条。翻页时由调用方指定；不传沿用配置里的上限。 */
    limit?: number;
} = {}): Promise<NotificationListRow[]> {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) {
        return [];
    }

    if (before && after)
        throw new Error(
            'Notification cursors before and after are mutually exclusive'
        );
    const normalizedSearch = String(search || '').trim();
    const normalizedFilters = normalizeNotificationFilters(filters);
    const [maxTableSize, searchLimit] = await Promise.all([
        configRepository.getInt('maxTableSize_v2', 500),
        configRepository.getInt('searchLimit', 50000)
    ]);
    const isSearchOrFiltered =
        Boolean(normalizedSearch) || normalizedFilters.length > 0;
    const limit = normalizeNotificationLimit(
        requestedLimit ?? (isSearchOrFiltered ? searchLimit : maxTableSize),
        isSearchOrFiltered ? 50000 : 500
    );
    const perTableLimit = isSearchOrFiltered ? limit : limit * 2;
    const isDefaultList = !normalizedSearch && normalizedFilters.length === 0;
    const query = {
        userId: normalizedUserId,
        search: normalizedSearch,
        source,
        filters: normalizedFilters,
        perTableLimit,
        limit,
        // 翻页时不展开未读：那条 SQL 没有 LIMIT，会把整张未读表拖进来。
        includeUnseen: isDefaultList && !before && !after,
        beforeCreatedAt: before?.createdAt ?? '',
        beforeId: before?.id ?? '',
        afterCreatedAt: after?.createdAt ?? '',
        afterId: after?.id ?? ''
    } satisfies NotificationListQueryInput;
    const rows = await commands.appNotificationListQuery(query);
    return rows.map(normalizeNotificationListRow);
}

/** Account/source-wide anomalous stored row counts, independent of search and paging. */
export async function queryNotificationDiagnostics(
    userId: string
): Promise<NotificationDiagnosticsQueryOutput> {
    return commands.appNotificationDiagnosticsQuery({
        userId: normalizeUserId(userId)
    });
}

export type NotificationPendingPage = Omit<
    NotificationPendingQueryOutput,
    'rows'
> & {
    rows: NotificationRow[];
};

/** 有界业务待办页；完整计数独立于历史缓存/未读角标。 */
export async function queryPendingNotifications({
    userId,
    before,
    after,
    limit = 50
}: NotificationUserOptions & {
    before?: NotificationCursor;
    after?: NotificationCursor;
    limit?: number;
} = {}): Promise<NotificationPendingPage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
        throw new Error(
            'Pending notification limit must be an integer in 1..200'
        );
    if (before && after)
        throw new Error(
            'Pending notification before and after are mutually exclusive'
        );
    const cursor = before ?? after;
    if (cursor && (!cursor.createdAt.trim() || !cursor.id.trim()))
        throw new Error(
            'Pending notification cursor requires timestamp and id'
        );
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId)
        return {
            rows: [],
            totalCount: 0,
            hasMore: false,
            nextCursor: null,
            queriedAt: ''
        };
    const page = await commands.appNotificationPendingQuery({
        userId: normalizedUserId,
        limit,
        beforeCreatedAt: before?.createdAt ?? '',
        beforeId: before?.id ?? '',
        afterCreatedAt: after?.createdAt ?? '',
        afterId: after?.id ?? ''
    });
    return { ...page, rows: page.rows.map(normalizeNotificationListRow) };
}

/** 查询完整 VRChat 历史，在 SQL LIMIT 前按来源排除 vrcc. 类型。 */
export async function queryVrchatNotifications({
    userId,
    search = '',
    before,
    after,
    limit
}: NotificationUserOptions & {
    search?: string;
    before?: NotificationCursor;
    after?: NotificationCursor;
    limit?: number;
}): Promise<NotificationRow[]> {
    return queryNotifications({
        userId,
        search,
        before,
        after,
        limit,
        source: 'vrchat'
    });
}

/** 查询账号通知历史，来源前缀筛选包含未来新增 vrcc. 类型。 */
export async function queryVrccNotifications({
    userId,
    search = '',
    before,
    after,
    limit
}: NotificationUserOptions & {
    search?: string;
    before?: NotificationCursor;
    after?: NotificationCursor;
    limit?: number;
}): Promise<NotificationRow[]> {
    return queryNotifications({
        userId,
        search,
        before,
        after,
        limit,
        source: 'vrcc'
    });
}

async function expireNotificationV2({
    userId,
    id
}: NotificationUserOptions & { id?: string } = {}) {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedId = normalizeUserId(id);
    if (!normalizedUserId || !normalizedId) {
        return;
    }

    await commands.appNotificationV2Expire(normalizedUserId, normalizedId);
}

async function seenNotificationV2({
    userId,
    id
}: NotificationUserOptions & { id?: string } = {}) {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedId = normalizeUserId(id);
    if (!normalizedUserId || !normalizedId) {
        return;
    }

    await commands.appNotificationV2MarkSeen(normalizedUserId, normalizedId);
}

async function updateNotificationExpired({
    userId,
    notification
}: NotificationUserOptions & { notification?: NotificationRecord } = {}) {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedId = normalizeUserId(notification?.id);
    if (!normalizedUserId || !normalizedId) {
        return;
    }

    await commands.appNotificationUpdateExpired(
        normalizedUserId,
        normalizedId,
        Boolean(notification?.$isExpired)
    );
}

async function deleteNotification({
    userId,
    id
}: NotificationUserOptions & { id?: string }) {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedId = id?.trim() ?? '';
    if (!normalizedUserId || !normalizedId) {
        return;
    }

    await commands.appNotificationDelete(normalizedUserId, normalizedId);
}

async function expireNotification({
    userId,
    id
}: NotificationUserOptions & { id?: string }) {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedId = id?.trim() ?? '';
    if (!normalizedUserId || !normalizedId) {
        return;
    }

    await commands.appNotificationExpire(normalizedUserId, normalizedId);
}

async function sendRequestInvite({
    receiverUserId,
    params = {}
}: NotificationActionOptions = {}) {
    const normalizedReceiverUserId = receiverUserId?.trim() ?? '';
    if (!normalizedReceiverUserId) {
        return null;
    }

    const input = {
        receiverUserId: normalizedReceiverUserId,
        params
    } satisfies VrchatRequestInviteSendInput;
    const response = await commands.appVrchatRequestInviteSend(input);
    return unwrapVrchatNotificationResponse(
        response,
        `requestInvite/${encodeURIComponent(normalizedReceiverUserId)}`
    );
}

async function sendRequestInvitePhoto({
    receiverUserId,
    params = {},
    imageData
}: NotificationActionOptions = {}) {
    const normalizedReceiverUserId = receiverUserId?.trim() ?? '';
    const normalizedImageData = imageData?.trim() ?? '';
    if (!normalizedReceiverUserId || !normalizedImageData) {
        return null;
    }

    const input = {
        receiverUserId: normalizedReceiverUserId,
        params,
        imageData: normalizedImageData
    } satisfies VrchatRequestInvitePhotoSendInput;
    const response = await commands.appVrchatRequestInvitePhotoSend(input);
    return unwrapVrchatNotificationResponse(
        response,
        `requestInvite/${encodeURIComponent(normalizedReceiverUserId)}/photo`
    );
}

async function sendBoop({
    userId,
    emojiId = '',
    inventoryItemId = ''
}: NotificationActionOptions = {}) {
    const normalizedUserId = userId?.trim() ?? '';
    if (!normalizedUserId) {
        return null;
    }

    const input = {
        userId: normalizedUserId,
        emojiId: emojiId.trim(),
        inventoryItemId: inventoryItemId.trim()
    } satisfies VrchatBoopInput;
    const response = await commands.appVrchatBoopSend(input);
    return unwrapVrchatNotificationResponse(
        response,
        `users/${encodeURIComponent(normalizedUserId)}/boop`
    );
}

const notificationPersistenceRepository = Object.freeze({
    expireNotificationV2,
    queryNotifications,
    queryPendingNotifications,
    deleteNotification,
    expireNotification,
    sendRequestInvite,
    sendRequestInvitePhoto,
    sendBoop,
    seenNotificationV2,
    updateNotificationExpired
});

export { queryNotifications };
export default notificationPersistenceRepository;
