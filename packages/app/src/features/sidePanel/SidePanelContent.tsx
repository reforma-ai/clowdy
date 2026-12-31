import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { lazy, Suspense } from 'react';

import { useOptionalProjectState, useOptionalRootStore, useProjectUi } from '../../stores';
import { clearHostedBrowserTarget, useHostedBrowserTarget } from '../browser/hostedBrowserTarget';
import { InfoTab } from '../chats/InfoTab';
import { SideChatsView } from '../sideChats/SideChatsView';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { ActivePlaceProvider } from './ActivePlaceProvider';
import { panelPlace, placeKey } from './currentPlace';
import { panelPlaceTarget } from './infoSelection';

import type { HostedBrowserTarget } from '@clowdy/protocol';
import type { SidePanelTab } from '../../stores';

// Its own chunk, loaded when the Files or the Docs tab is first shown (they are one view): the editor and the file tree are the heaviest part of the panel.
const FilesTab = lazy(() => import('../files/FilesTab'));
// Likewise for the terminal: xterm is loaded when the tab is first shown.
const TerminalTab = lazy(() => import('../terminal/TerminalTab'));
// And for the tasks, whose screen is the heaviest after the editor.
const TasksTab = lazy(() => import('../tasks').then(({ Screen }) => ({ default: Screen })));
// And for the changes: the diff view and the editor's languages come with it.
const ChangesTab = lazy(() => import('../changes/ChangesTab'));
const BrowserTab = lazy(() => import('../browser/BrowserTab'));
const DeviceBrowserPage = lazy(() => import('../browser/DeviceBrowserPage'));
const DeviceBrowserTabsPage = lazy(() => import('../browser/DeviceBrowserTabsPage'));
const HostedBrowserPage = lazy(() => import('../browser/HostedBrowserPage'));

/** What a tab of the side panel shows, without the panel around it: the column of a wide window and the full page of a phone both draw it. */
export function SidePanelContent({ tab: chosen }: { tab: SidePanelTab }) {
    const root = useOptionalRootStore();
    const spaceProject = useOptionalProjectState();
    const ui = useProjectUi();
    const { binding, activeProject } = root
        ? panelPlaceTarget(root, spaceProject, ui)
        : { binding: undefined, activeProject: spaceProject };
    const browserProject = binding?.state;
    const browserPlace =
        chosen === 'browser' && browserProject?.project.folders.length ? panelPlace(browserProject, ui) : undefined;
    const targetPlace = browserPlace
        ? {
              folderId: browserPlace.folder.id,
              ...(browserPlace.workspace && { workspaceId: browserPlace.workspace.id }),
          }
        : undefined;
    const hostedTarget = useHostedBrowserTarget(binding?.transport, binding?.project.id, targetPlace);
    // A window that browses through the device itself shows an agent's hosted page as before.
    const servesTabs = !!binding?.transport.capabilities?.deviceBrowserTabs && !window.desktop?.browser?.device;
    const clearTarget = () => {
        if (binding && targetPlace) clearHostedBrowserTarget(binding.transport, binding.project.id, targetPlace);
    };
    const deviceName = binding && (root?.daemonLabel(binding.daemonId) ?? m.desktop_device_tabs_this_device());
    const hostedPage = (target?: HostedBrowserTarget) =>
        binding && (
            <HostedBrowserPage
                key={JSON.stringify([binding.daemonId, binding.project.id, browserPlace && placeKey(browserPlace)])}
                transport={binding.transport}
                projectId={binding.project.id}
                deviceName={deviceName}
                place={browserPlace}
                target={target}
                onTargetClosed={target && clearTarget}
            />
        );

    return (
        <>
            {chosen === 'info' && (
                <ActivePlaceProvider showUnavailable>
                    <InfoTab key={JSON.stringify([binding?.daemonId, activeProject?.id])} />
                </ActivePlaceProvider>
            )}
            {(chosen === 'files' || chosen === 'docs') && (
                <ActivePlaceProvider showUnavailable>
                    <Suspense fallback={<PanelLoadingState />}>
                        <FilesTab variant={chosen} />
                    </Suspense>
                </ActivePlaceProvider>
            )}
            {chosen === 'terminal' && (
                <ActivePlaceProvider showUnavailable>
                    <Suspense fallback={<PanelLoadingState />}>
                        <TerminalTab />
                    </Suspense>
                </ActivePlaceProvider>
            )}
            {chosen === 'tasks' && (
                <Suspense fallback={<PanelLoadingState />}>
                    <TasksTab inPanel />
                </Suspense>
            )}
            {chosen === 'changes' && (
                <ActivePlaceProvider showUnavailable>
                    <Suspense fallback={<PanelLoadingState />}>
                        <ChangesTab />
                    </Suspense>
                </ActivePlaceProvider>
            )}
            {chosen === 'browser' && (
                <ActivePlaceProvider showUnavailable>
                    <Suspense fallback={<PanelLoadingState />}>
                        {!binding ? (
                            <PanelEmptyState label={m.desktop_connections_couldn_t_open_a_browser_tab()} />
                        ) : hostedTarget && !servesTabs ? (
                            hostedPage(hostedTarget)
                        ) : binding.isLocal ? (
                            // A web page cannot hold a browser of its own, so it shows the one of the daemon.
                            !window.desktop && binding.transport.hostedBrowser ? (
                                hostedPage()
                            ) : (
                                <BrowserTab key={activeProject?.id ?? ui.projectId} />
                            )
                        ) : (
                            <DeviceBrowserPage
                                key={JSON.stringify([binding.daemonId, spaceProject?.id, binding.project.id])}
                                daemonId={binding.daemonId}
                                uiProjectId={spaceProject?.id ?? ui.projectId}
                                projectId={binding.project.id}
                                place={browserPlace}
                                hosted={
                                    servesTabs ? (
                                        <DeviceBrowserTabsPage
                                            key={JSON.stringify([
                                                binding.daemonId,
                                                binding.project.id,
                                                binding.transport.hostedBrowserGeneration,
                                            ])}
                                            transport={binding.transport}
                                            projectId={binding.project.id}
                                            deviceName={deviceName ?? m.desktop_device_tabs_this_device()}
                                            place={browserPlace}
                                            savedTarget={hostedTarget}
                                            clearSavedTarget={clearTarget}
                                            fallback={hostedPage(hostedTarget)}
                                        />
                                    ) : (
                                        hostedPage()
                                    )
                                }
                            />
                        )}
                    </Suspense>
                </ActivePlaceProvider>
            )}
            {chosen === 'sideChats' && (
                <ActivePlaceProvider showUnavailable>
                    <SideChatsView
                        docked
                        onDock={() => {
                            const store = sideChatsOf(ui.projectId);
                            ui.closeSidePanel();
                            ui.showSidePanelTab(store.previousPanelTab);
                            store.setDocked(false);
                        }}
                        onClose={() => ui.closeSidePanel()}
                    />
                </ActivePlaceProvider>
            )}
        </>
    );
}
