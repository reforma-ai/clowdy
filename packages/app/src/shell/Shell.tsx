import * as m from '@clowdy/i18n/messages';
import { useAppLocale } from '@clowdy/i18n/react';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { Screen as AgentsScreen } from '../features/agents';
import { FirstDevice } from '../features/agents/FirstDevice';
import { SpaceSwitcher } from '../features/agents/SpaceSwitcher';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { isConnected } from '../features/backends/backendsView';
import { WebClientConfirmation } from '../features/backends/ClientTrustNotice';
import { BrowserDownloads } from '../features/browser/BrowserDownloads';
import { BrowserLinks } from '../features/browser/BrowserLinks';
import { BrowserPreview } from '../features/browser/BrowserPreview';
import { openQuickSearch, quickSearchCommands } from '../features/quickSearch';
import { SettingsDialog } from '../features/settings';
import { FloatingSideChats } from '../features/sideChats/FloatingSideChats';
import { SidePanelLayout, SidePanelRail, useSidePanel, useWindowFitsHalf } from '../features/sidePanel';
import { railLabels } from '../features/sidePanel/railLabelsPreference';
import { Screen as TasksScreen } from '../features/tasks';
import { ChordHud, hotkeys, installDispatcher, useCommands } from '../hotkeys';
import { ScreenLoader } from '../shared';
import { useRootStore } from '../stores';
import { FindBar } from './FindBar';
import { NoProject } from './NoProject';
import styles from './Shell.module.css';
import { SyncBanner } from './SyncBanner';
import { shellCommands } from './shellCommands';
import { spaceSwitch } from './spaceSwitch';
import { TitleBand } from './TitleBand';
import { Unreachable } from './Unreachable';

/**
 * The window: the rail at the right edge, as tall as the window (the panel's button, its tabs and Settings), which is there whether the panel is open or not, and the rest
 * of the window beside it: the title band across the top and under it the Agents screen (the list of chats and the chat beside it) with the side panel beside it while a
 * project's panel is open. Settings is a window over all this.
 */
export const Shell = observer(function Shell() {
    useAppLocale();
    const root = useRootStore();
    const panel = useSidePanel();

    useWindowFitsHalf();
    useEffect(() => {
        const timer = setInterval(() => {
            if (document.visibilityState === 'visible') void root.refreshSharedSpaces();
        }, 3000);
        return () => clearInterval(timer);
    }, [root]);
    useEffect(() => installDispatcher(hotkeys), []);
    useEffect(() => {
        root.setSpaceSwitch(spaceSwitch);
        return () => root.setSpaceSwitch(undefined);
    }, [root]);
    useCommands('app', shellCommands(root));
    useCommands(
        'app',
        quickSearchCommands({
            available: () => root.showsProjectScreen && root.hasActivePlace,
            open: tab => openQuickSearch(root, tab),
        })
    );

    const reserveRails = !root.cloudOnly && root.phase !== 'ready';

    return (
        <div className={styles.shell} data-side-rail-shown={panel.railShown || undefined}>
            <div className={styles.window} data-side-rail-compact={!railLabels.shown || undefined}>
                {(!root.cloudOnly || root.phase === 'ready') && <TitleBand />}
                <div
                    className={styles.body}
                    data-space-rail={(root.phase === 'ready' && spaceSwitcher.mode === 'rail') || undefined}
                >
                    {root.phase === 'ready' && spaceSwitcher.mode === 'rail' && <SpaceSwitcher vertical />}
                    <SidePanelLayout>
                        <main
                            className={cn(
                                styles.outlet,
                                root.phase !== 'ready' && styles.bare,
                                panel.open && styles.beside,
                                panel.expanded && styles.covered
                            )}
                            data-reserve-rails={reserveRails || undefined}
                            data-space-rail-reserved={(reserveRails && spaceSwitcher.mode === 'rail') || undefined}
                        >
                            <Outlet />
                        </main>
                    </SidePanelLayout>
                </div>
            </div>
            <SidePanelRail />
            <BrowserLinks />
            <BrowserDownloads />
            <FloatingSideChats />
            <BrowserPreview />
            <SyncBanner />
            <ChordHud />
            <FindBar />
            <SettingsDialog />
        </div>
    );
});

const Outlet = observer(function Outlet() {
    const root = useRootStore();
    const project = root.selectedProject;

    if (root.phase === 'loading') {
        return <ScreenLoader label={root.cloudOnly ? m.desktop_loading_spaces() : m.desktop_settings_copy_loading()} />;
    }

    const pending = root.pendingRemoteSelection;
    if (pending && !project) {
        if (pending.status === 'connecting') return <ScreenLoader label={m.desktop_connecting_to_devices()} />;
        return (
            <Unreachable
                message={pending.error ?? m.desktop_settings_space_remote_lost()}
                onRetry={() => void root.retryPendingSelection()}
                onUseLocal={root.cloudOnly ? undefined : () => root.clearPendingSelection()}
            />
        );
    }

    // The desktop shell hands over the daemon's address once, while the page loads: only a reload finds a daemon that started or moved since.
    if (root.phase === 'unreachable')
        return (
            <Unreachable
                message={root.loadError}
                onRetry={() => (window.desktop ? location.reload() : void root.load())}
            />
        );

    const store = root.backends;
    if (store && root.needsWebClientConfirmation) {
        const space = project ? root.spaceForUiProject(project.id) : undefined;
        return <WebClientConfirmation fallback={<FirstDevice store={store} space={space} />} />;
    }

    if (!project) {
        const connection = store?.activeRemote;
        const emptyOrganization = root.organizations.length >= 2 && root.activeOrganization;
        if (!emptyOrganization && root.cloudOnly && store && connection?.user && isConnected(connection)) {
            const directory = store.directories.get(connection.id);
            if (!directory) return <ScreenLoader label={m.desktop_connecting_to_devices()} />;
            if (!directory.machinesError && directory.machines.length === 0) return <FirstDevice store={store} />;
        }
        return <NoProject />;
    }

    if (project.status === 'loading') return <ScreenLoader label={m.desktop_settings_copy_loading()} />;

    if (project.status === 'failed') return <Unreachable message={project.error} onRetry={() => void project.load()} />;

    const hasAgentBindings =
        root.projectBindings(project.id).length > 0 || root.spaceMachineChoices(project.id).length > 0;
    return !root.cloudOnly && project.backendOnly && !hasAgentBindings ? <TasksScreen /> : <AgentsScreen />;
});
