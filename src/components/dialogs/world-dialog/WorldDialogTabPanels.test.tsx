// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const renders = vi.hoisted(() => ({ vrcc: 0, instances: 0 }));

vi.mock('./WorldVrccPanel', () => ({
    WorldVrccPanel: ({ worldId }: { worldId: string }) => {
        renders.vrcc += 1;
        const [sort, setSort] = useState('hot');
        return (
            <button onClick={() => setSort('new')}>
                {worldId} {sort}
            </button>
        );
    }
}));
vi.mock('./WorldDialogInstancesPanel', () => ({
    WorldDialogInstancesPanel: () => {
        renders.instances += 1;
        return <div>instances panel</div>;
    }
}));
vi.mock('../previous-instances-table/DialogInstanceHistoryList', () => ({
    DialogInstanceHistoryList: () => <div>history panel</div>
}));
vi.mock('@/components/economy/EconomyStoreListings', () => ({
    EconomyStoreListings: () => <div>store panel</div>
}));

import type { WorldProfileRecord } from '@/domain/entities/world';

import type {
    WorldDialogTabCommands,
    WorldDialogTabModel
} from './WorldDialogTabbedView';
import { WorldDialogTabPanels } from './WorldDialogTabPanels';

const world: WorldProfileRecord = {
    id: 'wrld_test',
    name: 'Test World',
    description: '',
    authorId: 'usr_author',
    authorName: 'Author',
    capacity: 16,
    createdAt: '2026-01-01T00:00:00Z',
    favorites: 0,
    heat: 0,
    imageUrl: '',
    isLabs: false,
    occupants: 0,
    platforms: ['standalonewindows'],
    popularity: 0,
    publicationDate: null,
    recommendedCapacity: 16,
    releaseStatus: 'public',
    tags: [],
    thumbnailImageUrl: '',
    updatedAt: '2026-01-01T00:00:00Z',
    visits: 0
};
const noop = () => {};
const commands: WorldDialogTabCommands = {
    onChangeTab: noop,
    onOpenScreenshot: noop,
    onPreviousInstancesChange: noop,
    onRefresh: noop,
    onRefreshScreenshots: noop,
    onSaveMemo: noop
};

function model(activeTab: string, worldId = 'wrld_test'): WorldDialogTabModel {
    return {
        actionStatus: '',
        activeTab,
        authorTags: [],
        currentUserId: 'usr_me',
        displayInstanceRows: [],
        favoriteRate: 0,
        friendVisits: null,
        hasPersistData: false,
        isInstanceLocation: false,
        lastVisitedInstance: undefined,
        memo: '',
        previousInstances: [],
        previewUrl: '',
        restrictions: [],
        attributes: [],
        screenshots: [],
        screenshotsError: '',
        screenshotsRefreshDisabled: false,
        screenshotsStatus: 'idle',
        tabs: [
            { value: 'instances', label: 'Instances' },
            { value: 'vrcc', label: 'Vrcc' },
            { value: 'info', label: 'Info' }
        ],
        totalVisitTime: 0,
        visibleInstanceUserIds: new Set(),
        world: { ...world, id: worldId },
        worldDialogShortName: ''
    };
}

function panels(activeTab: string, worldId?: string) {
    return (
        <WorldDialogTabPanels
            tabModel={model(activeTab, worldId)}
            tabCommands={commands}
        />
    );
}

describe('WorldDialogTabPanels', () => {
    afterEach(() => {
        cleanup();
        renders.vrcc = 0;
        renders.instances = 0;
    });

    it('lazily mounts vrcc and info while preserving the tour anchor', () => {
        render(panels('instances'));
        expect(renders.vrcc).toBe(0);
        expect(screen.queryByRole('textbox')).toBeNull();
        expect(
            document
                .querySelector('[data-tour="dialog-vrcc-tab"]')
                ?.getAttribute('role')
        ).toBe('tab');
    });

    it('keeps visited vrcc state and freezes parent-driven renders while hidden', () => {
        const view = render(panels('vrcc'));
        fireEvent.click(screen.getByText('wrld_test hot'));
        view.rerender(panels('instances'));
        expect(screen.getByText('wrld_test new')).toBeTruthy();
        const hiddenRenders = renders.vrcc;
        view.rerender(panels('instances'));
        expect(renders.vrcc).toBe(hiddenRenders);
        view.rerender(panels('vrcc'));
        expect(screen.getByText('wrld_test new')).toBeTruthy();
        expect(renders.vrcc).toBeGreaterThan(hiddenRenders);
    });

    it('keeps the info memo draft after visiting another tab', () => {
        const view = render(panels('info'));
        fireEvent.change(screen.getByRole('textbox'), {
            target: { value: 'draft memo' }
        });
        view.rerender(panels('instances'));
        view.rerender(panels('info'));
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
            'draft memo'
        );
    });

    it('drops previously visited tabs when switching worlds', () => {
        const view = render(panels('vrcc'));
        view.rerender(panels('instances'));
        view.rerender(panels('instances', 'wrld_other'));
        expect(screen.queryByText('wrld_test hot')).toBeNull();
        view.rerender(panels('vrcc', 'wrld_other'));
        expect(screen.getByText('wrld_other hot')).toBeTruthy();
    });

    it('resets the memo draft when switching worlds with info active', () => {
        const view = render(panels('info'));
        fireEvent.change(screen.getByRole('textbox'), {
            target: { value: 'old world draft' }
        });
        view.rerender(panels('info', 'wrld_other'));
        expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(
            ''
        );
    });

    it('resets vrcc local state when switching worlds with vrcc active', () => {
        const view = render(panels('vrcc'));
        fireEvent.click(screen.getByText('wrld_test hot'));
        view.rerender(panels('vrcc', 'wrld_other'));
        expect(screen.getByText('wrld_other hot')).toBeTruthy();
    });
});
