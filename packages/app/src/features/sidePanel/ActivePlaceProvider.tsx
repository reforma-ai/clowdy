import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, ProjectUiProvider, useOptionalProjectState, useOptionalRootStore } from '../../stores';
import { WorkspaceBindingProvider, workspaceBinding } from '../../stores/WorkspaceBinding';
import { panelPlaceTarget } from './infoSelection';

import type { ReactNode } from 'react';

/**
 * Binds the active place (its native `ProjectState`, Space `ProjectUi`, `WorkspaceBinding`, and daemon `Transport`)
 * to a subtree such as a side-panel tab, the right rail, or the floating Ask window.
 *
 * When `showUnavailable` is set and the chosen device is offline, connecting, or revoked, renders a fail-closed
 * empty state with Retry instead of falling back to another device.
 */
export const ActivePlaceProvider = observer(function ActivePlaceProvider({
    children,
    showUnavailable = false,
}: {
    children: ReactNode;
    showUnavailable?: boolean;
}) {
    const root = useOptionalRootStore();
    const contextProject = useOptionalProjectState();
    const spaceProject =
        root && contextProject
            ? (root.projectState(
                  typeof root.uiProjectIdFor === 'function' ? root.uiProjectIdFor(contextProject.id) : contextProject.id
              ) ?? contextProject)
            : (root?.selectedProject ?? contextProject);
    const ui =
        root && spaceProject
            ? typeof root.projectUi === 'function'
                ? root.projectUi(spaceProject.id)
                : root.ui.forProject(spaceProject.id)
            : root?.selectedProjectUi;
    const { binding, requestedUnavailableDaemonId, activeProject } = root
        ? panelPlaceTarget(root, spaceProject, ui)
        : { binding: undefined, requestedUnavailableDaemonId: undefined, activeProject: spaceProject };
    const activeTransport =
        binding?.transport ??
        (requestedUnavailableDaemonId && root ? root.daemons.transportOf(requestedUnavailableDaemonId) : undefined);

    if (showUnavailable && requestedUnavailableDaemonId) {
        const entry = root?.daemons.entryOf(requestedUnavailableDaemonId);
        const connecting = entry?.status === 'connecting';
        const title = connecting
            ? m.desktop_side_panel_connecting({
                  machine: root?.daemonLabel(requestedUnavailableDaemonId) ?? m.desktop_side_panel_this_machine(),
              })
            : entry?.status === 'revoked'
              ? m.desktop_conversation_workspace_access_was_revoked()
              : m.desktop_conversation_this_remote_machine_is_offline();
        const description = !connecting && entry?.error && entry.error !== title ? entry.error : undefined;
        return (
            <PanelEmptyState
                title={title}
                description={description}
                action={
                    !connecting ? (
                        <Button
                            variant="bordered"
                            onPress={() => {
                                void root?.retryEnrolledDaemon(requestedUnavailableDaemonId, spaceProject?.id);
                            }}
                        >
                            {m.desktop_retry()}
                        </Button>
                    ) : undefined
                }
            />
        );
    }

    if (!activeProject || !ui) return children;
    return (
        <ProjectUiProvider value={ui}>
            <ProjectProvider value={activeProject}>
                {root && spaceProject ? (
                    <WorkspaceBindingProvider
                        value={workspaceBinding(root, spaceProject.id, binding, requestedUnavailableDaemonId)}
                    >
                        {activeTransport ? (
                            <PlaceTransportProvider value={activeTransport}>{children}</PlaceTransportProvider>
                        ) : (
                            children
                        )}
                    </WorkspaceBindingProvider>
                ) : (
                    children
                )}
            </ProjectProvider>
        </ProjectUiProvider>
    );
});
