import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore
} from 'react';

import { queryNotificationDiagnostics } from '@/repositories/notificationPersistenceRepository';
import {
    getNotificationScopeGeneration,
    subscribeNotificationScope
} from '@/services/vrcNotificationService';
import { captureNotificationScope } from '@/services/vrcNotificationService';
import { useRuntimeStore } from '@/state/runtimeStore';

export const NOTIFICATION_DIAGNOSTICS_THROTTLE_MS = 30_000;
export type NotificationDiagnostics = Awaited<
    ReturnType<typeof queryNotificationDiagnostics>
>;
export type NotificationDiagnosticsStatus =
    | 'idle'
    | 'loading'
    | 'ready'
    | 'error';
type Snapshot = {
    scopeKey: string;
    epoch: number;
    data: NotificationDiagnostics | null;
    status: NotificationDiagnosticsStatus;
};

/** Account/source-wide physical-row diagnostics. Search, filters and pages are not inputs. */
export function useNotificationDiagnostics(
    userId: string | undefined,
    enabled: boolean,
    revision: unknown
) {
    const endpoint = useRuntimeStore((state) => state.auth.currentUserEndpoint);
    const authUserId = useRuntimeStore((state) => state.auth.currentUserId);
    // Reset increments the notification generation even if the same account logs back in.
    const scopeGeneration = useSyncExternalStore(
        subscribeNotificationScope,
        getNotificationScopeGeneration
    );
    const scopeKey = JSON.stringify([
        userId,
        endpoint,
        authUserId,
        scopeGeneration,
        enabled
    ]);
    const [identity, setIdentity] = useState({ scopeKey, epoch: 0 });
    if (identity.scopeKey !== scopeKey) {
        setIdentity({ scopeKey, epoch: identity.epoch + 1 });
    }
    const epoch = identity.epoch;
    const active = useRef(identity);
    useLayoutEffect(() => {
        active.current = identity;
    }, [identity]);
    const revisionRef = useRef(revision);
    useLayoutEffect(() => {
        revisionRef.current = revision;
    }, [revision]);
    const control = useRef<{
        markDirty(): void;
        retry(): void;
    } | null>(null);
    const [snapshot, setSnapshot] = useState<Snapshot | null>(null);

    useEffect(() => {
        let disposed = false;
        let busy = false;
        let dirty = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let lastStarted = -Infinity;
        let seenRevision = revisionRef.current;
        const scope = captureNotificationScope();
        const valid = () => {
            const current = captureNotificationScope();
            return (
                !disposed &&
                enabled &&
                Boolean(userId) &&
                scope !== null &&
                current !== null &&
                active.current.scopeKey === scopeKey &&
                active.current.epoch === epoch &&
                scope?.currentUserId === userId &&
                scope.currentUserEndpoint === String(endpoint ?? '') &&
                current?.currentUserId === scope.currentUserId &&
                current.currentUserEndpoint === scope.currentUserEndpoint &&
                current.generation === scope.generation
            );
        };
        const schedule = () => {
            if (!valid() || !dirty || busy || timer !== undefined) return;
            const remaining = Math.max(
                0,
                lastStarted + NOTIFICATION_DIAGNOSTICS_THROTTLE_MS - Date.now()
            );
            timer = setTimeout(() => {
                timer = undefined;
                void run();
            }, remaining);
        };
        const run = async () => {
            if (!valid() || busy) return;
            busy = true;
            dirty = false;
            lastStarted = Date.now();
            setSnapshot((previous) => ({
                scopeKey,
                epoch,
                data:
                    previous?.scopeKey === scopeKey && previous.epoch === epoch
                        ? previous.data
                        : null,
                status: 'loading'
            }));
            try {
                const data = await queryNotificationDiagnostics(userId!);
                if (valid())
                    setSnapshot({ scopeKey, epoch, data, status: 'ready' });
            } catch {
                // Unknown is not zero. Preserve the last confirmed counts on refresh failure.
                if (valid())
                    setSnapshot((previous) => ({
                        scopeKey,
                        epoch,
                        data: previous?.data ?? null,
                        status: 'error'
                    }));
            } finally {
                busy = false;
                if (valid()) schedule(); // At most one coalesced trailing read, still throttled.
            }
        };
        const controller = {
            markDirty() {
                if (seenRevision === revisionRef.current) return;
                seenRevision = revisionRef.current;
                if (!valid()) return;
                dirty = true;
                schedule();
            },
            retry() {
                if (!valid()) return;
                if (busy) {
                    dirty = true;
                    return;
                }
                if (timer !== undefined) clearTimeout(timer);
                timer = undefined;
                void run();
            }
        };
        control.current = controller;
        setSnapshot(null);
        void run();
        return () => {
            disposed = true;
            if (timer !== undefined) clearTimeout(timer);
            if (control.current === controller) control.current = null;
        };
    }, [userId, enabled, endpoint, scopeKey, epoch]);

    useEffect(() => {
        control.current?.markDirty();
    }, [revision]);
    const visible =
        snapshot?.scopeKey === scopeKey && snapshot.epoch === epoch
            ? snapshot
            : null;
    return {
        data: visible?.data ?? null,
        status:
            visible?.status ??
            (enabled && userId && authUserId === userId ? 'loading' : 'idle'),
        retry: useCallback(() => control.current?.retry(), [])
    };
}

export type NotificationDiagnosticsState = ReturnType<
    typeof useNotificationDiagnostics
>;
