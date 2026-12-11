import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from '@clowdy/components/Resizable';
import { Show } from '@clowdy/components/Show';
import { Vsc } from '@clowdy/icons/14';
import { turnScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useWorkspaceTransport } from '../../daemon/useWorkspaceTransport';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { type ChatWorkspaceScope, useChatWorkspace } from '../sidePanel/workspaceTarget';
import { ChangesList, type ChangesListHandle } from './ChangesList';
import { ChangesSidebar } from './ChangesSidebar';
import { ChangesToolbar } from './ChangesToolbar';
import styles from './ChangesView.module.css';
import { CHANGES_READING_MIN_WIDTH, CHANGES_SIDEBAR_MIN_WIDTH } from './layout';
import { placeChangesOf } from './PlaceChanges';
import { changesSidebarLayout } from './sidebarLayout';
import { useBoxWidth } from './useBoxWidth';
import { IssuingChatContext, useChatGitHubIdentity } from './useChatGitHubIdentity';
import { useGitFacts } from './useGitFacts';

import type { Chat, ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';
import type { GitHubIdentity } from './gitHubIdentity';

/**
 * The button that shows and hides the sidebar. It is at the right edge of the view whichever the state, so a second press lands where the first did: at the end of the reading
 * area's toolbar while the sidebar is hidden, and at the end of the sidebar's own header while it is shown (the two bars are one height and have their buttons the same distance
 * from the edge). Pressed while the sidebar is shown. One takes the other's place, so after a press from the keyboard the new one takes the focus.
 */
function SidebarToggle({ open, onPress }: { open: boolean; onPress: () => void }) {
    return (
        <Button
            variant="filling"
            color="secondary"
            size="sm"
            iconOnly
            aria-label="Source control"
            tooltip={open ? 'Hide source control' : 'Show source control'}
            tooltipPlacement="bottom"
            isPressed={open}
            data-sidebar-toggle=""
            onPress={event => {
                onPress();

                if (event.pointerType === 'keyboard')
                    requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-sidebar-toggle]')?.focus());
            }}
        >
            <Vsc aria-hidden="true" />
        </Button>
    );
}

/**
 * The sidebar's panel and the edge to drag it by. It is built each time the sidebar opens, which is when its width is read, with an id of its own each time: the panel library
 * keeps the last layout of every set of ids, in percentages, and would bring it back in place of the width, which is a different size when the view was resized meanwhile.
 */
function Sidebar({
    panelRef,
    width,
    children,
}: {
    panelRef: ReturnType<typeof usePanelRef>;
    width: number;
    children: ReactNode;
}) {
    const [opened] = useState(width);
    const id = useId();

    return (
        <>
            <ResizableHandle aria-label="Resize the sidebar" />

            <ResizablePanel
                id={id}
                panelRef={panelRef}
                className={styles.side}
                defaultSize={opened}
                minSize={CHANGES_SIDEBAR_MIN_WIDTH}
                groupResizeBehavior="preserve-pixel-size"
            >
                {children}
            </ResizablePanel>
        </>
    );
}

/**
 * The tab's view of one place that is ready: the diffs at the left and, at their right on an edge to drag, the sidebar; the edge and the sidebar's visibility are the window's
 * choice, as the file tree's are. It reads the place's git facts (`useGitFacts`, which the strip and Info read too) and reads the list of its scope when it appears, when the
 * scope changes and when the facts start a new round of reads, which is all the triggers the tab has. The fold state resets to the Source Control preference when the view opens.
 */
type ChangesViewProps = {
    projectId: ProjectId;
    place: Place;
    chat?: Pick<Chat, 'id' | 'lastRun'>;
    workspace?: ChatWorkspaceScope;
};

export function ChangesView(props: ChangesViewProps) {
    const context = useChatWorkspace();
    const workspace = props.workspace ?? context;
    if (workspace === null) return <PanelEmptyState title="Workspace unavailable for this chat" />;
    return workspace ? (
        <ChangesLayout
            {...props}
            projectId={workspace.target.projectId}
            place={workspace.target.place}
            workspace={workspace}
        />
    ) : (
        <NativeChangesView {...props} />
    );
}

const NativeChangesView = observer(function NativeChangesView(props: ChangesViewProps) {
    const gitHubIdentity = useChatGitHubIdentity(props.projectId, props.chat?.id, props.place);
    return <ChangesLayout {...props} gitHubIdentity={gitHubIdentity} />;
});

const ChangesLayout = observer(function ChangesLayout({
    projectId,
    place,
    chat,
    workspace,
    gitHubIdentity,
}: ChangesViewProps & { gitHubIdentity?: GitHubIdentity }) {
    const transport = useWorkspaceTransport(workspace);
    const enabled =
        !workspace ||
        (workspace.target.operations?.includes('chat-git-status') &&
            workspace.target.operations.includes('chat-git-changes'));
    const facts = useGitFacts(enabled ? projectId : undefined, place, workspace);
    const model = useMemo(() => {
        if (!facts) return undefined;
        const model = placeChangesOf(transport, facts);
        model.readonlyTarget = !!workspace;
        model.viewedWritable =
            !!workspace?.target.operations?.includes('chat-git-viewed-set') &&
            !!workspace.target.operations.includes('chat-git-viewed-clear');
        return model;
    }, [transport, facts, workspace]);
    const sidebar = usePanelRef();
    const list = useRef<ChangesListHandle>(null);
    const id = useId();
    const [boxRef, width] = useBoxWidth();
    // A group built in a box that has no width yet lays itself out at that width, which squeezes the sidebar to its narrowest and leaves it there once the box grows: it is built when
    // the box has a width, and stays built.
    const [sized, setSized] = useState(false);
    const generation = facts?.generation;
    const scope = model?.effectiveScope;
    // What the open chat's latest run changed is one of the scopes: the tab is told which, since the place's view is shared by the chats that work in it.
    const { id: chatId, lastRun } = chat ?? {};
    // A chat of a Space reaches GitHub with the identity picked for it, which the sidebar shows and every move to GitHub of the place follows.
    const runScope = lastRun && turnScope(lastRun.startTree, lastRun.endTree);
    const wanted = model?.revealRequest;
    const listed = model?.changes?.files;

    // The facts read the place when this is the first to look at it, which starts a round: the list is read once, for that round, and not before it.
    useEffect(() => {
        if (!model) return;

        model.sync(model.facts.generation);
        // The uncommitted files too, whichever scope is shown: `Discard changes…` on a diff card is offered by that list, which the commit box reads only while the sidebar is shown.
        model.syncUncommitted(model.facts.generation);
    }, [model, scope, generation]);

    useEffect(() => model?.setRun(chatId, runScope), [model, chatId, runScope]);

    useEffect(() => model?.resetFolds(), [model]);

    // A press on a file of the last run plate: its card opens and comes to the top once the list of the run has it.
    useEffect(() => {
        if (!model || wanted === undefined || !listed?.some(file => file.path === wanted)) return;

        model.reveal(wanted);
        model.clearRevealRequest();
        requestAnimationFrame(() => list.current?.scrollToFile(wanted));
    }, [model, wanted, listed]);

    // Before the paint, so a view built again (another space, another place) is not shown empty for a frame.
    useLayoutEffect(() => {
        if (width > 0) setSized(true);
    }, [width]);

    if (!enabled)
        return (
            <PanelEmptyState title="Changes unavailable" description="This machine does not support chat Git reads" />
        );
    if (!model) return null;

    const { open } = changesSidebarLayout;
    const toggle = () => changesSidebarLayout.toggle();

    // The actions of the tab are the open chat's: each move to GitHub is gated by that chat's own identity.
    return (
        <IssuingChatContext value={chatId}>
            <div ref={boxRef} className={styles.root}>
                <Show when={sized}>
                    <ResizablePanelGroup
                        orientation="horizontal"
                        // Only the person's own drag is kept: a window that is resized, or a width the range had to correct, changes the layout too.
                        onLayoutChanged={(_layout, meta) => {
                            if (!meta.isUserInteraction) return;

                            // After the layout has landed: a key press announces its change a step before the panel's size shows it.
                            requestAnimationFrame(() => {
                                if (sidebar.current) changesSidebarLayout.setWidth(sidebar.current.getSize().inPixels);
                            });
                        }}
                    >
                        <ResizablePanel
                            id={`${id}-reading`}
                            className={styles.reading}
                            minSize={CHANGES_READING_MIN_WIDTH}
                        >
                            <ChangesToolbar
                                model={model}
                                end={
                                    <>
                                        <SidebarToggle open={open} onPress={toggle} />
                                        {!open && !workspace && <ClosePanelButton />}
                                    </>
                                }
                            />
                            <ChangesList ref={list} model={model} place={place} />
                        </ResizablePanel>

                        <Show when={open}>
                            <Sidebar panelRef={sidebar} width={changesSidebarLayout.width}>
                                <ChangesSidebar
                                    model={model}
                                    workspace={workspace}
                                    place={place}
                                    projectId={projectId}
                                    gitHubIdentity={gitHubIdentity}
                                    toggle={!workspace && <ClosePanelButton />}
                                />
                            </Sidebar>
                        </Show>
                    </ResizablePanelGroup>
                </Show>
            </div>
        </IssuingChatContext>
    );
});
