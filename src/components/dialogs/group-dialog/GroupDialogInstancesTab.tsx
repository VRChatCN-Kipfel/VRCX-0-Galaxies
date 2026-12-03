import { EyeOffIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
    ToolbarActions,
    ToolbarRefreshButton,
    ToolbarStatus,
    ToolbarToggle
} from '@/components/layout/ToolbarControls';
import type { GroupDialogInstanceRow } from '@/domain/entities/group';
import { userFacingErrorMessage } from '@/lib/errorDisplay';
import { useRuntimeStore } from '@/state/runtimeStore';

import { GroupInstanceRows, isGroupInstanceFull } from './GroupInstanceRows';

export function GroupDialogInstancesTab({
    instances,
    currentUserId,
    onRefresh
}: {
    instances: GroupDialogInstanceRow[];
    currentUserId: string | null;
    onRefresh: () => void | Promise<void>;
}) {
    const { t } = useTranslation();
    const [hideFull, setHideFull] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [refreshError, setRefreshError] = useState('');
    const instancesStatus = useRuntimeStore(
        (state) => state.groupInstances.status
    );
    const instancesError = useRuntimeStore(
        (state) => state.groupInstances.error
    );
    const loading = refreshing || instancesStatus === 'running';
    const error =
        refreshError ||
        (!loading && instancesStatus === 'error'
            ? instancesError || 'Failed to refresh group instances.'
            : '');

    async function refresh() {
        if (loading) {
            return;
        }
        setRefreshing(true);
        setRefreshError('');
        try {
            await onRefresh();
        } catch (error) {
            setRefreshError(
                userFacingErrorMessage(
                    error,
                    'Failed to refresh group instances.'
                )
            );
        } finally {
            setRefreshing(false);
        }
    }
    const rows = useMemo(() => {
        const joinableFirst = [...instances].sort(
            (left, right) =>
                Number(isGroupInstanceFull(left)) -
                Number(isGroupInstanceFull(right))
        );
        return hideFull
            ? joinableFirst.filter((instance) => !isGroupInstanceFull(instance))
            : joinableFirst;
    }, [hideFull, instances]);

    return (
        <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
                <ToolbarToggle
                    icon={EyeOffIcon}
                    label={t('dialog.world.instances.filter_hide_unavailable')}
                    pressed={hideFull}
                    onPressedChange={setHideFull}
                />
                <ToolbarStatus className="mr-auto tabular-nums">
                    {hideFull ? `${rows.length}/${instances.length}` : null}
                </ToolbarStatus>
                <ToolbarActions>
                    <ToolbarRefreshButton
                        onRefresh={() => void refresh()}
                        loading={loading}
                        disabled={loading}
                    />
                </ToolbarActions>
            </div>
            {error ? (
                <div role="alert" className="text-destructive text-sm">
                    {error}
                </div>
            ) : null}
            <GroupInstanceRows instances={rows} currentUserId={currentUserId} />
        </div>
    );
}
