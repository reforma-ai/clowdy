import { Button } from '@clowdy/components/Button';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { Show } from '@clowdy/components/Show';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Terminal } from '@clowdy/icons/14';
import { Plus } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef } from 'react';

import { externalBrowserUrl } from '../../bridge/browser';
import { isLocalAddress } from '../../bridge/linkDestinations';
import { StatusDot } from '../../shared';
import { useOptionalRootStore, useProjectState, useProjectUi } from '../../stores';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { openHostedBrowserLink } from '../browser/hostedBrowserLinks';
import { terminalQuoteReference } from '../chats/codeQuote';
import { quoteReferenceIntoComposer, useHasComposer } from '../chats/composerBridge';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { useCloseTarget } from '../sidePanel/closeTarget';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { isPlaceReady, type Place, panelPlace } from '../sidePanel/currentPlace';
import { PlaceWaiting } from '../sidePanel/PlaceWaiting';
import { TerminalCommandsButton } from './TerminalCommands';
import { TerminalHost } from './TerminalHost';
import styles from './TerminalTab.module.css';
import { TerminalView } from './TerminalView';
import { terminalLabels } from './terminalLabels';
import { useTerminalsStore } from './useTerminalsStore';

import type { FolderId, ProjectId, WorkspaceId } from '@clowdy/protocol';
import type { TerminalSession } from './TerminalsStore';

/**
 * The shell that is chosen, with its banners. The xterm lives in the session's view and only moves between hosts here, so what was on the screen, and the scrollback,
 * are there when the tab comes back. `onEmptied` is told when the daemon takes the shell away and it was the folder's last.
 */
export function TerminalShell({ session, onEmptied }: { session: TerminalSession; onEmptied?: () => void }) {
    const root = useOptionalRootStore();
    const ui = useProjectUi();
    const store = useTerminalsStore();
    const binding = useWorkspaceBinding();
    const hasComposer = useHasComposer();
    const onGone = useCallback(() => {
        store.forget(session);

        if (store.sessionsOf(session.info.projectId, session.info.folderId, session.info.workspaceId).length === 0)
            onEmptied?.();
    }, [store, session, onEmptied]);

    const openLinkInPanel = (uri: string): boolean => {
        const url = externalBrowserUrl(uri);
        const capabilities = binding?.transport.capabilities;
        const canBrowseDevice =
            capabilities?.deviceBrowserTabs ||
            capabilities?.hostedBrowserStream ||
            (capabilities?.localFilesystem === false && binding?.transport.hostedBrowser !== undefined);
        if (
            !url ||
            !isLocalAddress(url) ||
            !binding ||
            binding.status !== 'connected' ||
            !canBrowseDevice ||
            !root?.ui.hasPanelTab('browser')
        )
            return false;

        openHostedBrowserLink(binding, url);
        ui.openSidePanelTab('browser');
        return true;
    };

    useEffect(() => {
        const view = session.view;

        if (!(view instanceof TerminalView)) return undefined;

        view.setAddToChat(
            hasComposer
                ? selected => {
                      const sessions = store.sessionsOf(
                          session.info.projectId,
                          session.info.folderId,
                          session.info.workspaceId
                      );
                      const index = sessions.findIndex(candidate => candidate.id === session.id);
                      const label =
                          index >= 0
                              ? terminalLabels(sessions.map(candidate => candidate.info))[index]!
                              : (session.info.server ?? session.info.shell);
                      const quote = terminalQuoteReference(
                          { label, terminalId: session.id, path: session.info.logPath },
                          selected
                      );
                      const taken = quote !== undefined && quoteReferenceIntoComposer(quote);

                      if (taken) ui.showChat();

                      return taken;
                  }
                : undefined
        );

        return () => view.setAddToChat(undefined);
    }, [session, store, hasComposer, ui]);

    return (
        <>
            <TerminalHost session={session} onGone={onGone} openLinkInPanel={openLinkInPanel} />
            <Show when={session.status === 'reconnecting'}>
                <div className={styles.banner}>
                    <Text variant="sm" color="secondary">
                        {m.desktop_connections_reconnecting()}
                    </Text>
                </div>
            </Show>
            <Show when={!session.isRunning}>
                <div className={styles.banner}>
                    <Text variant="sm" color="secondary">
                        {m.desktop_terminal_process_exited()}
                    </Text>
                    <Button
                        size="xs"
                        variant="filled"
                        color="secondary"
                        onPress={() =>
                            void store.start(
                                session.info.projectId,
                                session.info.folderId,
                                undefined,
                                session.info.workspaceId
                            )
                        }
                    >
                        {m.desktop_workspace_new_terminal()}
                    </Button>
                </div>
            </Show>
        </>
    );
}

/** The tabs of the place's shells; `onEmptied` is told when closing a shell left the place with none. */
const TerminalBar = observer(function TerminalBar({
    projectId,
    folderId,
    workspaceId,
    place,
    onEmptied,
}: {
    projectId: ProjectId;
    folderId: FolderId;
    workspaceId?: WorkspaceId;
    place: Place;
    onEmptied: () => void;
}) {
    const store = useTerminalsStore();
    const sessions = store.sessionsOf(projectId, folderId, workspaceId);
    const active = store.activeOf(projectId, folderId, workspaceId);
    const labels = terminalLabels(sessions.map(session => session.info));

    return (
        <TabStrip
            aria-label={m.desktop_workspace_terminals()}
            end={
                <div className={styles.close}>
                    <TerminalCommandsButton place={place} />
                    <ClosePanelButton />
                </div>
            }
            afterTabs={
                <Button
                    className={styles.add}
                    size="sm"
                    variant="filling"
                    color="secondary"
                    iconOnly
                    tooltip={m.desktop_workspace_new_terminal()}
                    tooltipPlacement="bottom"
                    aria-label={m.desktop_workspace_new_terminal()}
                    onPress={() => void store.start(projectId, folderId, undefined, workspaceId)}
                >
                    <Plus aria-hidden="true" />
                </Button>
            }
        >
            {sessions.map((session, index) => (
                <Tab
                    key={session.id}
                    label={labels[index]}
                    aria-description={session.isBusy ? m.desktop_conversation_running_command() : undefined}
                    icon={
                        <span className={styles.tabIcon}>
                            <Terminal aria-hidden="true" />
                            {session.isBusy && <StatusDot className={styles.busyDot} size="sm" tone="success" />}
                        </span>
                    }
                    active={session === active}
                    closeLabel={m.desktop_close_named({ name: labels[index] })}
                    onSelect={() => store.select(session)}
                    onClose={() => {
                        // The shell is gone from the list at once; the daemon is told meanwhile.
                        void store.close(session);

                        if (store.sessionsOf(projectId, folderId, workspaceId).length === 0) onEmptied();
                    }}
                />
            ))}
        </TabStrip>
    );
});

/**
 * The side panel's Terminal tab: the shells the daemon runs in the place the window is working in (the folder, or the worktree of the open chat: the same place the Info and
 * Files tabs name), a tab for each, and the one that is chosen drawn below. The shells belong to the daemon, so they outlive the tab, a reload of the window and, when the
 * daemon is on another machine, the connection. A worktree's shells are its own, shared by the chats that work in it, and are none of the folder's. The tab is never open on
 * nothing: looking at a place that has no shell starts one, and closing the last one shuts the panel (or starts a new one when the person keeps the panel open). When no shell can be started, a toast says why and the panel shuts.
 * A chat whose worktree is not made yet gets a note, and no shell: there is no place to start one in.
 */
/** How long a phone stays on the tab before it starts a shell. */
const SWIPE_PAUSE_MS = 400;

export default function TerminalTab() {
    const project = useProjectState();
    const ui = useProjectUi();
    const place = panelPlace(project, ui);

    return isPlaceReady(place) ? <ReadyTerminalTab place={place} /> : <PlaceWaiting />;
}

const ReadyTerminalTab = observer(function ReadyTerminalTab({ place }: { place: Place }) {
    const project = useProjectState();
    const ui = useProjectUi();
    const store = useTerminalsStore();
    const projectId = project.project.id;
    const folderId = place.folder.id;
    const workspaceId = place.workspace?.id;
    const rootRef = useRef<HTMLDivElement>(null);
    const active = store.activeOf(projectId, folderId, workspaceId);
    const compact = useOptionalRootStore()?.ui.compact === true;
    // On a phone the tab is also drawn while a swipe passes over it.
    const isShown = !compact || (ui.sidePanelOpen && ui.sidePanelTab === 'terminal');
    const shutIfEmpty = useCallback(() => {
        if (store.sessionsOf(projectId, folderId, workspaceId).length > 0) return;
        // With the panel kept open the tab is still never open on nothing: a new shell takes the place of the last one.
        if (closeWithLastTab.enabled) ui.closeSidePanel();
        else void store.ensureOne(projectId, folderId, workspaceId);
    }, [store, ui, projectId, folderId, workspaceId]);

    useCloseTarget(rootRef, {
        close: () => {
            const current = store.activeOf(projectId, folderId, workspaceId);

            if (current) {
                void store.close(current);
                shutIfEmpty();
            } else {
                ui.closeSidePanel();
            }
        },
    });

    useEffect(() => {
        // A shell found on first load is selected just like a shell opened here.
        if (active) store.select(active);
    }, [store, active]);

    useEffect(() => {
        if (!isShown) return;
        // A tab that went before the shells were read has nothing to start for.
        let current = true;

        // Swiping on to the next tool leaves no shell behind.
        void (compact ? new Promise(resolve => setTimeout(resolve, SWIPE_PAUSE_MS)) : Promise.resolve())
            .then(() => (current ? store.load(projectId, true) : undefined))
            .then(() => (current ? store.ensureOne(projectId, folderId, workspaceId) : undefined))
            .then(session => {
                if (!current || session) return;

                toast.error({
                    title: m.desktop_workspace_couldn_t_start_a_terminal(),
                    message: store.error || undefined,
                });
                ui.closeSidePanel();
            });

        return () => {
            current = false;
        };
    }, [store, ui, projectId, folderId, workspaceId, compact, isShown]);

    useEffect(() => store.observeProject(projectId), [store, projectId]);

    return (
        <div ref={rootRef} className={styles.root}>
            <TerminalBar
                projectId={projectId}
                folderId={folderId}
                workspaceId={workspaceId}
                place={place}
                onEmptied={shutIfEmpty}
            />
            <div className={styles.stage}>
                <Show when={active} fallback={<PanelLoadingState />}>
                    {session => <TerminalShell key={session.id} session={session} onEmptied={shutIfEmpty} />}
                </Show>
            </div>
        </div>
    );
});
