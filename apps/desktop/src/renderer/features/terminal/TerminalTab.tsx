import { Button } from '@clowdy/components/Button';
import { For } from '@clowdy/components/For';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { Show } from '@clowdy/components/Show';
import { Tab, TabStrip } from '@clowdy/components/TabStrip';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Terminal } from '@clowdy/icons/14';
import { Plus } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect } from 'react';

import { useProjectState, useProjectUi } from '../../stores';
import { codeQuote } from '../chats/codeQuote';
import { quoteIntoComposer, useHasComposer } from '../chats/composerBridge';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import { isPlaceReady, type Place, panelPlace } from '../sidePanel/currentPlace';
import { PlaceWaiting } from '../sidePanel/PlaceWaiting';
import { useChatWorkspace } from '../sidePanel/workspaceTarget';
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
    const ui = useProjectUi();
    const store = useTerminalsStore();
    const scope = useChatWorkspace();
    const hasComposer = useHasComposer() && !scope;
    const onGone = useCallback(() => {
        store.forget(session);

        if (store.sessionsOf(session.info.projectId, session.info.folderId, session.info.workspaceId).length === 0)
            onEmptied?.();
    }, [store, session, onEmptied]);

    useEffect(() => {
        const view = session.view;

        if (!(view instanceof TerminalView)) return undefined;

        const logPath = session.info.logPath;

        view.setAddToChat(
            hasComposer && logPath
                ? selected => {
                      const taken = quoteIntoComposer(codeQuote(logPath, selected));

                      if (taken) ui.showChat();

                      return taken;
                  }
                : undefined
        );

        return () => view.setAddToChat(undefined);
    }, [session, hasComposer, ui]);

    return (
        <>
            <TerminalHost session={session} onGone={onGone} />
            <Show when={session.status === 'reconnecting'}>
                <div className={styles.banner}>
                    <Text variant="sm" color="secondary">
                        Reconnecting
                    </Text>
                </div>
            </Show>
            <Show when={!session.isRunning}>
                <div className={styles.banner}>
                    <Text variant="sm" color="secondary">
                        Process exited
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
                        New terminal
                    </Button>
                </div>
            </Show>
        </>
    );
}

/** The tabs of the place's shells; `onEmptied` is told when closing a shell left the place with none. */
function TerminalBar({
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
    const scope = useChatWorkspace();
    const store = useTerminalsStore();
    const sessions = store.sessionsOf(projectId, folderId, workspaceId);
    const active = store.activeOf(projectId, folderId, workspaceId);
    const labels = terminalLabels(sessions.map(session => session.info));

    return (
        <TabStrip
            aria-label="Terminals"
            end={
                <div className={styles.close}>
                    {!scope && <TerminalCommandsButton place={place} />}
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
                    tooltip="New terminal"
                    tooltipPlacement="bottom"
                    aria-label="New terminal"
                    onPress={() => void store.start(projectId, folderId, undefined, workspaceId)}
                >
                    <Plus aria-hidden="true" />
                </Button>
            }
        >
            <For each={sessions}>
                {(session, index) => (
                    <Tab
                        key={session.id}
                        label={labels[index]}
                        icon={<Terminal aria-hidden="true" />}
                        active={session === active}
                        closeLabel={`Close ${labels[index]}`}
                        onSelect={() => store.select(session)}
                        onClose={() => {
                            // The shell is gone from the list at once; the daemon is told meanwhile.
                            void store.close(session);

                            if (store.sessionsOf(projectId, folderId, workspaceId).length === 0) onEmptied();
                        }}
                    />
                )}
            </For>
        </TabStrip>
    );
}

/**
 * The side panel's Terminal tab: the shells the daemon runs in the place the window is working in (the folder, or the worktree of the open chat: the same place the Info and
 * Files tabs name), a tab for each, and the one that is chosen drawn below. The shells belong to the daemon, so they outlive the tab, a reload of the window and, when the
 * daemon is on another machine, the connection. A worktree's shells are its own, shared by the chats that work in it, and are none of the folder's. The tab is never open on
 * nothing: looking at a place that has no shell starts one, and closing the last one shuts the panel (or starts a new one when the person keeps the panel open). When no shell can be started, a toast says why and the panel shuts.
 * A chat whose worktree is not made yet gets a note, and no shell: there is no place to start one in.
 */
export default function TerminalTab() {
    const scope = useChatWorkspace();
    const ui = useProjectUi();
    if (scope === null || (!scope && ui.routedChat)) return <Text>Workspace unavailable for this chat</Text>;
    return <ReadyTerminalTab />;
}

const ReadyTerminalTab = observer(function ReadyTerminalTab() {
    const project = useProjectState();
    const ui = useProjectUi();
    const store = useTerminalsStore();
    const scope = useChatWorkspace();
    const projectId = scope?.target.projectId ?? project.project.id;
    const place = scope?.target.place ?? panelPlace(project, ui);
    const folderId = place.folder.id;
    const workspaceId = place.workspace?.id;
    const ready = isPlaceReady(place);
    const active = ready ? store.activeOf(projectId, folderId, workspaceId) : undefined;
    const shutIfEmpty = useCallback(() => {
        if (store.sessionsOf(projectId, folderId, workspaceId).length > 0) return;
        // With the panel kept open the tab is still never open on nothing: a new shell takes the place of the last one.
        if (closeWithLastTab.enabled) ui.closeSidePanel();
        else void store.ensureOne(projectId, folderId, workspaceId);
    }, [store, ui, projectId, folderId, workspaceId]);

    useEffect(() => {
        // A worktree that is not made yet has no place to start a shell in; the tab starts one when it is.
        if (!ready) return undefined;

        // A tab that went before the shells were read has nothing to start for.
        let current = true;

        void store
            .load(projectId)
            .then(() => (current ? store.ensureOne(projectId, folderId, workspaceId) : undefined))
            .then(session => {
                if (!current || session) return;

                toast.error({ title: 'Couldn’t start a terminal', message: store.error || undefined });
                ui.closeSidePanel();
            });

        return () => {
            current = false;
        };
    }, [store, ui, projectId, folderId, workspaceId, ready]);

    if (!ready) return <PlaceWaiting />;

    return (
        <div className={styles.root}>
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
