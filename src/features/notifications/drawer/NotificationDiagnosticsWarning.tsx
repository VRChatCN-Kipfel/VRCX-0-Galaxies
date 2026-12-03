import type { NotificationSourceKey } from './NotificationSourceCapsule';
import type { NotificationDiagnosticsState } from './useNotificationDiagnostics';

type Props = {
    source: NotificationSourceKey;
    diagnostics: NotificationDiagnosticsState;
    /** Caller translates the three diagnostics keys after locale owner approval. */
    labels: {
        anomalyWarning(count: number): string;
        notRefreshed: string;
        retry: string;
    };
};

/** Presentation only: never starts history, pending, search or diagnostics requests. */
export function NotificationDiagnosticsWarning({
    source,
    diagnostics,
    labels
}: Props) {
    const count = diagnostics.data?.bySource[source].totalCount;
    const failed = diagnostics.status === 'error';
    if (!(count !== undefined && count > 0) && !failed) return null;
    return (
        <div
            role="status"
            aria-live="polite"
            className="border-border/60 bg-muted/30 text-muted-foreground rounded-md border px-3 py-2 text-xs"
        >
            {count !== undefined && count > 0 ? (
                <p>{labels.anomalyWarning(count)}</p>
            ) : null}
            {failed ? (
                <div className="flex items-center gap-2">
                    <span>{labels.notRefreshed}</span>
                    <button
                        type="button"
                        onClick={diagnostics.retry}
                        className="text-foreground underline underline-offset-2"
                    >
                        {labels.retry}
                    </button>
                </div>
            ) : null}
        </div>
    );
}
