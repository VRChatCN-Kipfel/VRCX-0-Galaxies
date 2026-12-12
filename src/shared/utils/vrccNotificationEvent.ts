// SPDX-License-Identifier: MPL-2.0

import { VRCC_NOTIFICATION_SOURCE } from '@/shared/constants/vrccNotificationSource';

import { isVrccNotification } from './vrccNotification';

export type VrccNotificationEvent =
    (typeof VRCC_NOTIFICATION_SOURCE.kinds)[number];
const knownKinds = new Set<string>(VRCC_NOTIFICATION_SOURCE.kinds);

type EventInput =
    | { source?: string; type?: string; eventKind?: string }
    | null
    | undefined;

export function resolveVrccNotificationEvent(
    notification: EventInput
): VrccNotificationEvent | null {
    const kind = notification?.eventKind;
    return isVrccNotification(notification) && kind && knownKinds.has(kind)
        ? (kind as VrccNotificationEvent)
        : null;
}
