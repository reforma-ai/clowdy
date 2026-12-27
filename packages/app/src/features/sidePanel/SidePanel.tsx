import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { ArrowLeft, ArrowRight } from '@clowdy/icons/14';
import { lazy, Suspense, useRef } from 'react';

import { useOptionalProjectState, useOptionalRootStore, useProjectUi } from '../../stores';
import { clearHostedBrowserTarget, useHostedBrowserTarget } from '../browser/hostedBrowserTarget';
import { InfoTab } from '../chats/InfoTab';
import { SideChatsView } from '../sideChats/SideChatsView';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { ActivePlaceProvider } from './ActivePlaceProvider';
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
const DeviceBrowserPage = lazy(() => import('../browser/DeviceBrowserPage'));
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
    const { binding, activeProject } = root
        ? panelPlaceTarget(root, spaceProject, ui)
        : { binding: undefined, activeProject: spaceProject };
    const { tab: chosen, noHalf, setSize } = useSidePanel();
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
                                ) : hostedTarget ? (
                                    <HostedBrowserPage
                                        transport={binding.transport}
                                        projectId={binding.project.id}
                                        place={browserPlace}
                                        target={hostedTarget}
                                        onTargetClosed={() =>
                                            targetPlace &&
                                            clearHostedBrowserTarget(binding.transport, binding.project.id, targetPlace)
                                        }
                                    />
                                ) : binding.isLocal ? (
                                    <BrowserTab key={activeProject?.id ?? ui.projectId} />
                                ) : (
                                    <DeviceBrowserPage
                                        key={JSON.stringify([binding.daemonId, spaceProject?.id, binding.project.id])}
                                        daemonId={binding.daemonId}
                                        uiProjectId={spaceProject?.id ?? ui.projectId}
                                        projectId={binding.project.id}
                                        place={browserPlace}
                                        hosted={
                                            <HostedBrowserPage
                                                key={JSON.stringify([
                                                    binding.daemonId,
                                                    binding.project.id,
                                                    browserPlace && placeKey(browserPlace),
                                                ])}
                                                transport={binding.transport}
                                                projectId={binding.project.id}
                                                place={browserPlace}
                                            />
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
                </div>
            </section>
        </aside>
    );
}
