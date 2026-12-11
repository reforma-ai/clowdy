import { Loader } from '@clowdy/components/Loader';
import { Text } from '@clowdy/components/Text';
import { cn } from '@clowdy/lib';
import { useEffect } from 'react';

import { Screen as AgentsScreen } from '../features/agents';
import { SpaceSwitcher } from '../features/agents/SpaceSwitcher';
import { spaceSwitcher } from '../features/agents/spaceSwitcherPreference';
import { linkedSharedChats, linkedSpaceChoice } from '../features/backends/linkedSharedChats';
import { SharedHistory } from '../features/backends/SharedHistory';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { BrowserDownloads } from '../features/browser/BrowserDownloads';
import { BrowserLinks } from '../features/browser/BrowserLinks';
import { BrowserPreview } from '../features/browser/BrowserPreview';
import { openQuickSearch, quickSearchCommands } from '../features/quickSearch';
import { RemoteBanner } from '../features/remote';
import { SettingsDialog } from '../features/settings';
import { FloatingSideChats } from '../features/sideChats/FloatingSideChats';
import { SidePanelLayout, SidePanelRail, useSidePanel, useWindowFitsHalf } from '../features/sidePanel';
import { ChordHud, hotkeys, installDispatcher, useCommands } from '../hotkeys';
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
export function Shell() {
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
            available: () =>
                root.showsProjectScreen &&
                !root.sharedChatsShown &&
                !(root.selectedProject && root.ui.forProject(root.selectedProject.id).routedChat),
            open: tab => openQuickSearch(root, tab),
        })
    );

    const routed = root.selectedProject && root.ui.forProject(root.selectedProject.id).routedChat;
    const WorkspaceLayout = routed ? RoutedWorkspaceLayout : SidePanelLayout;
    return (
        <div className={styles.shell} data-side-rail-shown={panel.railShown || undefined}>
            <div className={styles.window}>
                <TitleBand />
                <RemoteBanner />
                <div
                    className={styles.body}
                    data-space-rail={(root.phase === 'ready' && spaceSwitcher.mode === 'rail') || undefined}
                >
                    {root.phase === 'ready' && spaceSwitcher.mode === 'rail' && <SpaceSwitcher vertical />}
                    <WorkspaceLayout>
                        <main
                            className={cn(
                                styles.outlet,
                                root.phase !== 'ready' && styles.bare,
                                !routed && panel.open && styles.beside,
                                !routed && panel.expanded && styles.covered
                            )}
                        >
                            <Outlet />
                        </main>
                    </WorkspaceLayout>
                </div>
            </div>
            {!routed && <SidePanelRail />}
            {!routed && <BrowserLinks />}
            {!routed && <BrowserDownloads />}
            {!routed && <FloatingSideChats />}
            {!routed && <BrowserPreview />}
            <SyncBanner />
            <ChordHud />
            <FindBar />
            <SettingsDialog />
        </div>
    );
}

function Outlet() {
    const root = useRootStore();
    const project = root.selectedProject;

    if (root.phase === 'loading') return <Loading />;

    // The desktop shell hands over the daemon's address once, while the page loads: only a reload finds a daemon that started or moved since.
    if (root.phase === 'unreachable')
        return (
            <Unreachable
                message={root.loadError}
                onRetry={() => (window.desktop ? location.reload() : void root.load())}
            />
        );

    if (!project) return <NoProject />;

    if (project.status === 'loading') return <Loading />;

    if (project.status === 'failed') return <Unreachable message={project.error} onRetry={() => void project.load()} />;

    if (project.backendOnly) {
        const choice = root.sharedSpaces.find(choice => keyOf(choice) === project.id);
        return choice ? <SharedHistory choice={choice} /> : null;
    }
    return <ProjectScreen />;
}

function ProjectScreen() {
    const project = useRootStore().selectedProject;
    // A linked project's shared chats replace its local chats only while its backend account is signed in.
    const choice = project ? linkedSpaceChoice(project.id, project.project.name) : undefined;
    const shown = project ? linkedSharedChats.of(project.id, choice) : undefined;
    if (project && shown && choice)
        return <SharedHistory choice={choice} start={shown} onLocalChats={() => linkedSharedChats.hide(project.id)} />;
    return <AgentsScreen />;
}

function Loading() {
    return (
        <div className={styles.center}>
            <Loader size="xs" />
            <Text color="secondary">Loading…</Text>
        </div>
    );
}

function RoutedWorkspaceLayout({ children }: { children: import('react').ReactNode }) {
    return <>{children}</>;
}
