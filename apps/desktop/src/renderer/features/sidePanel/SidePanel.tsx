import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { PanelEmptyState, PanelHeader, PanelLoadingState } from '@clowdy/components/Panel';
import { ArrowLeft, ArrowRight } from '@clowdy/icons/14';
import { lazy, Suspense } from 'react';

import { useProjectUi } from '../../stores';
import { useRoutedWorkspaceState } from '../backends/useRoutedWorkspace';
import { InfoTab } from '../chats/InfoTab';
import { SideChatsView } from '../sideChats/SideChatsView';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { ClosePanelButton } from './ClosePanelButton';
import { SIDE_PANEL_TAB_LABELS } from './commands';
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

/**
 * The column at the right of the window, beside the page, as a second sidebar: a paper plate on the window's chrome that shows the tab that is chosen, which the
 * project keeps. The tabs are the items of the rail at the window's right edge (`SidePanelRail`), so a tool the panel is to have later (changes, and perhaps tasks
 * and docs) becomes an item of that rail. Expanded, it is drawn over the chat of the Agents screen as well as in its own column, from the chat's left edge to the column's
 * right one and as tall as the column (CSS anchors): the layout does not change, so the chat keeps its width, its scroll and its draft under it, and the column keeps its
 * width for the panel to come back to.
 */
export function SidePanel({ expanded, animateOnMount }: { expanded: boolean; animateOnMount: boolean }) {
    const ui = useProjectUi();
    const { tab: chosen, noHalf, setSize } = useSidePanel();
    const workspace = useRoutedWorkspaceState();
    const routed = Boolean(ui.routedChat);
    const enabled =
        !routed ||
        (workspace?.status === 'connected' && ['files', 'docs', 'terminal', 'changes', 'browser'].includes(chosen));

    return (
        <aside
            className={styles.panel}
            aria-label="Panel"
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
                        aria-label={expanded ? 'Restore side panel' : 'Expand side panel'}
                        tooltip={tooltipWithHotkey(expanded ? 'Restore side panel' : 'Expand side panel', [
                            'Double click',
                        ])}
                        onPress={() => setSize(expanded ? 'half' : 'wide')}
                    >
                        {expanded ? <ArrowRight size={12} /> : <ArrowLeft size={12} />}
                    </Button>
                </div>
            )}
            <section className={styles.plate} data-tab={chosen} aria-label={SIDE_PANEL_TAB_LABELS[chosen]}>
                <div className={styles.content}>
                    {!enabled ? (
                        <RoutedPanelStatus workspace={workspace} />
                    ) : (
                        <>
                            {chosen === 'info' && <InfoTab />}
                            {(chosen === 'files' || chosen === 'docs') && (
                                <Suspense fallback={<PanelLoadingState />}>
                                    <FilesTab variant={chosen} />
                                </Suspense>
                            )}
                            {chosen === 'terminal' && (
                                <Suspense fallback={<PanelLoadingState />}>
                                    <TerminalTab />
                                </Suspense>
                            )}
                            {chosen === 'tasks' && (
                                <Suspense fallback={<PanelLoadingState />}>
                                    <TasksTab />
                                </Suspense>
                            )}
                            {chosen === 'changes' && (
                                <Suspense fallback={<PanelLoadingState />}>
                                    <ChangesTab />
                                </Suspense>
                            )}
                            {chosen === 'browser' && (
                                <Suspense fallback={<PanelLoadingState />}>
                                    <BrowserTab key={ui.projectId} />
                                </Suspense>
                            )}
                            {chosen === 'sideChats' && (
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
                        </>
                    )}
                </div>
            </section>
        </aside>
    );
}

function RoutedPanelStatus({ workspace }: { workspace: ReturnType<typeof useRoutedWorkspaceState> }) {
    const status = workspace?.status;
    const title =
        status === 'connected'
            ? 'This panel is not available for remote chats yet'
            : status === 'offline'
              ? 'The chat’s machine is offline'
              : status === 'missing-worktree'
                ? 'Missing on disk'
                : status === 'unavailable'
                  ? 'The worktree could not be checked'
                  : status === 'missing' && workspace && 'lastPlace' in workspace && workspace.lastPlace
                    ? 'The chat’s worktree is unavailable'
                    : status === 'revoked'
                      ? 'Workspace access is unavailable'
                      : status === 'pending' || status === 'not_ready'
                        ? 'The worktree is not ready yet'
                        : status === 'connecting'
                          ? 'Connecting to the chat’s machine'
                          : 'Workspace unavailable for this chat';
    return (
        <>
            <PanelHeader>
                <span />
                <PanelHeader.Actions>
                    <ClosePanelButton />
                </PanelHeader.Actions>
            </PanelHeader>
            {status === 'connecting' ? (
                <PanelLoadingState label={title} />
            ) : (
                <PanelEmptyState
                    title={title}
                    description={
                        status === 'unavailable'
                            ? 'The directory could not be inspected. Check machine access or filesystem errors, then retry.'
                            : (status === 'missing' || status === 'missing-worktree') &&
                                workspace &&
                                'lastPlace' in workspace &&
                                workspace.lastPlace
                              ? `Last known location: ${workspace.lastPlace.path} on ${workspace.lastPlace.machineId}. The chat remains selected; restore the directory or check its mapping, then retry.`
                              : undefined
                    }
                    action={
                        workspace && status !== 'connected' && status !== 'unsupported' ? (
                            <Button variant="bordered" onPress={workspace.retry}>
                                Retry
                            </Button>
                        ) : undefined
                    }
                />
            )}
        </>
    );
}
