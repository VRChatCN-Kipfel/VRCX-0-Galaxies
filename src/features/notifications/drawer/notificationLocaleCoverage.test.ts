import { describe, expect, it } from 'vitest';

// Only notification-drawer calls and their resolved dynamic labels are in scope.
// SourceCapsule receives translated labels; it does not call t itself.
// M5's current-source mark-read keys are intentionally owned by a separate test.
const notificationUiKeys = [
    'notifications.vrcc_title',
    'vrcc.title',
    'vrcc.notifications.empty',
    'vrcc.current_map.open',
    'vrcc.crossings.open_page',
    'vrcc.tab.maps',
    'vrcc.tab.crossings',
    'side_panel.notification_center.group_pending',
    'side_panel.notification_center.group_action_history',
    'side_panel.notification_center.group_activity',
    'side_panel.notification_center.group_system',
    'side_panel.notification_center.source_filter',
    'side_panel.notification_center.loading_older',
    'side_panel.notification_center.no_more_history',
    'side_panel.notification_center.no_new_notifications',
    'side_panel.notification_center.view_more',
    'side_panel.notification_center.more_actions',
    'side_panel.notification_center.mark_read_failed',
    'side_panel.notification_center.mark_as_read',
    'side_panel.notification_center.join_now',
    ...[
        'label',
        'all',
        'relationships',
        'crossings',
        'maps',
        'feed',
        'daily',
        'chat',
        'xd',
        'support',
        'other',
        'empty',
        'search',
        'search_clear',
        'search_empty',
        'search_error',
        'searching'
    ].map((key) => `side_panel.notification_center.vrcc_filter.${key}`),
    'table.pagination.previous',
    'view.friend_log.latest',
    'view.friend_log.load_older_failed',
    'common.actions.refresh',
    ...['today', 'yesterday', 'unknown_sender', 'unread'].map(
        (key) => `view.notification.feed.${key}`
    ),
    ...[
        'accept',
        'invite',
        'decline_with_message',
        'decline',
        'ignore',
        'delete_log'
    ].map((key) => `view.notification.actions.${key}`),
    'view.notification.action.send_boop',
    'view.notification.action.mark_seen',
    'view.notification.action_scope.local',
    'view.notification.action_scope.vrchat',
    'view.notification.success.friend_request_ignored',
    'view.notifications.toast.marked_read_locally_only',
    'view.notifications.modal.ignore_friend_request',
    'view.notifications.modal.ignore',
    'view.notifications.modal.ignore_friend_request_consequence',
    'side_panel.notification_center.title_with_count',
    'view.notification.responses.acknowledge_and_dismiss',
    'view.notification.responses.unsubscribe_announcements',
    'view.notification.description.this_notification_does_not_expose_a_navigable_sender',
    ...[
        'notice',
        'link',
        'mutual',
        'gift',
        'invite',
        'yq',
        'map',
        'about',
        'cross',
        'today',
        'chat',
        'xd',
        'support'
    ].map((key) => `view.notification.filters.vrcc.${key}`)
];

const locales = [
    'cs',
    'de',
    'en',
    'es',
    'fr',
    'ja',
    'ko',
    'pt',
    'ru',
    'zh-CN',
    'zh-TW'
];

function resolveKey(catalog: unknown, key: string): unknown {
    return key.split('.').reduce<unknown>((value, part) => {
        if (!value || typeof value !== 'object') return undefined;
        return (value as Record<string, unknown>)[part];
    }, catalog);
}

describe('notification UI locale coverage', () => {
    it.each(locales)(
        '%s defines every scoped notification UI key',
        async (locale) => {
            const module = await import(`../../../localization/${locale}.json`);
            const catalog: unknown = module.default ?? module;
            const missing = notificationUiKeys.filter((key) => {
                const value = resolveKey(catalog, key);
                return typeof value !== 'string' || !value.trim();
            });
            expect(missing).toEqual([]);
        }
    );
});
