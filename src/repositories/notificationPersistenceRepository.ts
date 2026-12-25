import {
    commands,
    type HttpApiExecuteResponse,
    type NotificationDiagnosticsQueryOutput,
    type NotificationListCursor,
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

export type { NotificationListCursor };

export const NOTIFICATION_LIST_LOAD_LIMIT = 500;
export const NOTIFICATION_OLDER_PAGE_SIZE = 100;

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
    VRCC_NOTIFICATION_SOURCE.noticeType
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

type VrccKindQuery = {
    vrccKinds?: readonly string[];
    vrccOther?: boolean;
};

const VRCC_DEFAULT_HISTORY_LIMIT = 50;

export function notificationListCursorOf(
    row: Pick<NotificationListRow, 'createdAt' | 'id'> | undefined
): NotificationListCursor | null {
    return row?.id && row.createdAt
        ? { createdAt: row.createdAt, id: row.id }
        : null;
}

export async function queryNotifications({
    userId,
    search = '',
    source = '',
    filters = [],
    vrccKinds,
    vrccOther,
    before = null,
    after = null,
    limit: requestedLimit
}: NotificationUserOptions &
    VrccKindQuery & {
        search?: string;
        source?: '' | 'vrchat' | 'vrcc';
        filters?: string[];
        /** 向前翻页：上一页最后一行的游标。不给就是第一页（最新）。 */
        before?: NotificationListCursor | null;
        /** 紧邻的新页：SQL按ASC取LIMIT后返回DESC；不可与before同时使用。 */
        after?: NotificationListCursor | null;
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
    const isVrcc = source === VRCC_NOTIFICATION_SOURCE.source;
    const [maxTableSize, searchLimit] = await Promise.all([
        configRepository.getInt(
            'maxTableSize_v2',
            NOTIFICATION_LIST_LOAD_LIMIT
        ),
        configRepository.getInt('searchLimit', 50000)
    ]);
    const isSearchOrFiltered =
        Boolean(normalizedSearch) || normalizedFilters.length > 0;
    const limit = normalizeNotificationLimit(
        requestedLimit ??
            (isVrcc
                ? VRCC_DEFAULT_HISTORY_LIMIT
                : isSearchOrFiltered
                  ? searchLimit
                  : maxTableSize),
        isVrcc ? VRCC_DEFAULT_HISTORY_LIMIT : isSearchOrFiltered ? 50000 : 500
    );
    const perTableLimit = isSearchOrFiltered ? limit : limit * 2;
    const isDefaultList = !normalizedSearch && normalizedFilters.length === 0;
    const query = {
        userId: normalizedUserId,
        search: normalizedSearch,
        source,
        filters: normalizedFilters,
        ...(isVrcc && vrccKinds?.length
            ? { vrccKinds: normalizeNotificationFilters(vrccKinds) }
            : {}),
        ...(isVrcc && vrccOther ? { vrccOther } : {}),
        perTableLimit,
        limit,
        // 星遇历史和游标分页的结果都受页大小约束。
        includeUnseen: !isVrcc && isDefaultList && !before && !after,
        before,
        after
    } satisfies NotificationListQueryInput;
    const rows = await commands.appNotificationListQuery(query);
    if (isVrcc && rows.length > limit)
        throw new Error('History query exceeded page size');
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
    before?: NotificationListCursor;
    after?: NotificationListCursor;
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

/** 在 SQL LIMIT 前按来源查询完整 VRChat 历史。 */
export async function queryVrchatNotifications({
    userId,
    search = '',
    before,
    after,
    limit
}: NotificationUserOptions & {
    search?: string;
    before?: NotificationListCursor;
    after?: NotificationListCursor;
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

/** 按来源和事件种类查询有界的星遇历史。 */
export async function queryVrccNotifications({
    userId,
    search = '',
    before,
    after,
    limit,
    vrccKinds,
    vrccOther
}: NotificationUserOptions &
    VrccKindQuery & {
        search?: string;
        before?: NotificationListCursor;
        after?: NotificationListCursor;
        limit?: number;
    }): Promise<NotificationRow[]> {
    return queryNotifications({
        userId,
        search,
        before,
        after,
        limit,
        source: VRCC_NOTIFICATION_SOURCE.source,
        vrccKinds,
        vrccOther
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

export default notificationPersistenceRepository;
