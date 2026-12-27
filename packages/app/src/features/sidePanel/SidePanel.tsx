import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { ArrowLeft, ArrowRight } from '@clowdy/icons/14';
import { lazy, type ReactNode, Suspense, useRef } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import {
    ProjectProvider,
    ProjectUiProvider,
    useOptionalProjectState,
    useOptionalRootStore,
    useProjectUi,
} from '../../stores';
import { WorkspaceBindingProvider, workspaceBinding } from '../../stores/WorkspaceBinding';
import { InfoTab } from '../chats/InfoTab';
import { SideChatsView } from '../sideChats/SideChatsView';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { useCloseTarget } from './closeTarget';
import { SIDE_PANEL_TAB_LABELS } from './commands';
import { panelPlace, placeKey } from './currentPlace';
import { panelPlaceTarget } from './infoSelection';
import styles from './SidePanel.module.css';
import { useSidePanel } from './useSidePanel';

// Its own chunk, loaded when the Files or the Docs tab is first shown (they are one view): the editor and the file tree are the heaviest part of the panel.
const FilesTab = lazy(() => import('../files/FilesTab'));
// Likewise for the terminal: xterm is loaded when the tab is first shown.
const TerminalTab = lazy(() => import('../terminal/TerminalTab'));
// And for the tasks, whose screen is the heaviest after the editor.
const TasksTab = lazy(() => import('../tasks').then(({ Screen }) => ({ default: Screen })));
// And for the changes: the diff view and the editor's languages come with it.
const ChangesTab = lazy(() => import('../changes/ChangesTab'));
const BrowserTab = lazy(() => import('../browser/BrowserTab'));
const HostedBrowserPage = lazy(() => import('../browser/HostedBrowserPage'));

/**
 * The column at the right of the window, beside the page, as a second sidebar: a paper plate on the window's chrome that shows the tab that is chosen, which the
 * project keeps. The tabs are the items of the rail at the window's right edge (`SidePanelRail`), so a tool the panel is to have later (changes, and perhaps tasks
 * and docs) becomes an item of that rail. Expanded, it is drawn over the chat of the Agents screen as well as in its own column, from the chat's left edge to the column's
 * right one and as tall as the column (CSS anchors): the layout does not change, so the chat keeps its width, its scroll and its draft under it, and the column keeps its
 * width for the panel to come back to.
 */
export function SidePanel({ expanded, animateOnMount }: { expanded: boolean; animateOnMount: boolean }) {
    const root = useOptionalRootStore();
    const spaceProject = useOptionalProjectState();
    const ui = useProjectUi();
    const { binding, requestedUnavailableDaemonId, activeProject } = root
        ? panelPlaceTarget(root, spaceProject, ui)
        : { binding: undefined, requestedUnavailableDaemonId: undefined, activeProject: spaceProject };
    const activeTransport =
        binding?.transport ??
        (requestedUnavailableDaemonId && root ? root.daemons.transportOf(requestedUnavailableDaemonId) : undefined);
    const withPlace = (content: ReactNode) => {
        if (requestedUnavailableDaemonId) {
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
        if (!activeProject) return content;
        return (
            <ProjectUiProvider value={ui}>
                <ProjectProvider value={activeProject}>
                    {root && spaceProject ? (
                        <WorkspaceBindingProvider
                            value={workspaceBinding(root, spaceProject.id, binding, requestedUnavailableDaemonId)}
                        >
                            {activeTransport ? (
                                <PlaceTransportProvider value={activeTransport}>{content}</PlaceTransportProvider>
                            ) : (
                                content
                            )}
                        </WorkspaceBindingProvider>
                    ) : (
                        content
                    )}
                </ProjectProvider>
            </ProjectUiProvider>
        );
    };
    const { tab: chosen, noHalf, setSize } = useSidePanel();
    const panelRef = useRef<HTMLElement>(null);

    useCloseTarget(panelRef, {
        close: () => ui.closeSidePanel(),
    });

    return (
        <aside
            ref={panelRef}
            className={styles.panel}
            aria-label={m.desktop_workspace_panel()}
            data-side-panel=""
            data-expanded={expanded || undefined}
            data-opening={animateOnMount || undefined}
        >
            {chosen !== 'info' && !noHalf && (
                <div
                    className={styles.sizeHandle}
                    onDoubleClick={event => {
                        if (expanded && event.target === event.currentTarget) setSize('half');
                    }}
                >
                    <Button
                        className={styles.sizeButton}
                        data-side-panel-size=""
                        variant="filled"
                        color="primary"
                        size="xs"
                        iconOnly
                        aria-label={
                            expanded
                                ? m.desktop_workspace_restore_side_panel_text()
                                : m.desktop_workspace_expand_side_panel_text()
                        }
                        tooltip={tooltipWithHotkey(
                            expanded
                                ? m.desktop_workspace_restore_side_panel_text()
                                : m.desktop_workspace_expand_side_panel_text(),
                            ['Double click']
                        )}
                        onPress={() => setSize(expanded ? 'half' : 'wide')}
                    >
                        {expanded ? <ArrowRight size={12} /> : <ArrowLeft size={12} />}
                    </Button>
                </div>
            )}
            <section className={styles.plate} data-tab={chosen} aria-label={SIDE_PANEL_TAB_LABELS[chosen]}>
                <div className={styles.content}>
                    {chosen === 'info' &&
                        withPlace(<InfoTab key={JSON.stringify([binding?.daemonId, activeProject?.id])} />)}
                    {(chosen === 'files' || chosen === 'docs') &&
                        withPlace(
                            <Suspense fallback={<PanelLoadingState />}>
                                <FilesTab variant={chosen} />
                            </Suspense>
                        )}
                    {chosen === 'terminal' &&
                        withPlace(
                            <Suspense fallback={<PanelLoadingState />}>
                                <TerminalTab />
                            </Suspense>
                        )}
                    {chosen === 'tasks' && (
                        <Suspense fallback={<PanelLoadingState />}>
                            <TasksTab inPanel />
                        </Suspense>
                    )}
                    {chosen === 'changes' &&
                        withPlace(
                            <Suspense fallback={<PanelLoadingState />}>
                                <ChangesTab />
                            </Suspense>
                        )}
                    {chosen === 'browser' &&
                        withPlace(
                            <Suspense fallback={<PanelLoadingState />}>
                                {!binding ? (
                                    <PanelEmptyState label={m.desktop_connections_couldn_t_open_a_browser_tab()} />
                                ) : binding.isLocal ? (
                                    <BrowserTab key={activeProject?.id ?? ui.projectId} />
                                ) : (
                                    <HostedBrowserPage
                                        key={JSON.stringify([
                                            binding.daemonId,
                                            binding.project.id,
                                            activeProject && placeKey(panelPlace(activeProject, ui)),
                                        ])}
                                        transport={binding.transport}
                                        projectId={binding.project.id}
                                    />
                                )}
                            </Suspense>
                        )}
                    {chosen === 'sideChats' &&
                        withPlace(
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
                        )}
                </div>
            </section>
        </aside>
    );
}
