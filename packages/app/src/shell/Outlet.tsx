import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { lazy, Suspense } from 'react';

import { Screen as AgentsScreen } from '../features/agents';
import { FirstDevice } from '../features/agents/FirstDevice';
import { isConnected } from '../features/backends/backendsView';
import { WebClientConfirmation } from '../features/backends/ClientTrustNotice';
import { spaceFolderSetupConnection } from '../features/spaceFolders/SpaceFolders';
import { ScreenLoader } from '../shared';
import { useRootStore } from '../stores';
import { deviceStatusLabel } from './deviceStatusLabel';
import { NoProject } from './NoProject';
import { Unreachable } from './Unreachable';

// Loaded on demand, as the side panel's Tasks tab loads it: a static import here would pull the screen into the main chunk.
const TasksScreen = lazy(() => import('../features/tasks').then(({ Screen }) => ({ default: Screen })));

/** The page of the window: the selected project's screen, or what stands in for it while there is none. */
export const Outlet = observer(function Outlet() {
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

    if (root.isWebInitialLoading) {
        return <ScreenLoader label={deviceStatusLabel(root, project?.id) ?? m.desktop_connecting_to_devices()} />;
    }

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
            if (!directory.machinesError && root.machinesExceptThis(connection).length === 0)
                return <FirstDevice store={store} />;
        }
        return <NoProject />;
    }

    const space = root.spaceForUiProject(project.id);
    const canSetUp = Boolean(spaceFolderSetupConnection(root, space));
    const hasAgentBindings =
        root.projectBindings(project.id).some(binding => !root.isRemovedDevice(binding.daemonId)) ||
        root.spaceMachineChoices(project.id).length > 0;
    if (!root.cloudOnly && project.backendOnly && !hasAgentBindings && !canSetUp) {
        return (
            <Suspense fallback={<ScreenLoader />}>
                <TasksScreen />
            </Suspense>
        );
    }
    return <AgentsScreen />;
});
