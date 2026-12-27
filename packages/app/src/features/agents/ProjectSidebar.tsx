import { Button } from '@clowdy/components/Button';
import { Panel } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { Archive } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { attachHorizontalSwipe } from '../../gestures/horizontalSwipe';
import { swipeDecision } from '../../gestures/swipeTracker';
import { Unreachable } from '../../shell/Unreachable';
import { ProjectProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { isFolderMissing } from '../settings/projects/projectView';
import { AgentList } from './AgentList';
import { resolveSelection, visibleChats } from './agentTree';
import { HiddenFoldersButton } from './HiddenFoldersPopover';
import { ProjectDots } from './ProjectDots';
import styles from './ProjectSidebar.module.css';
import { archivedChatsOf, SpaceArchivePopover } from './SpaceMenu';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { type SidebarWorktrees, useSidebarWorktrees } from './useSidebarWorktrees';

import type { ProjectInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { ProjectState, RootStore } from '../../stores';

function orderedProjects(root: RootStore) {
    const list = root.shownProjects ?? root.projects;
    return [...list.filter(project => project.personal), ...list.filter(project => !project.personal)];
}

/** The personal space comes first, then the others in their order. */
function neighborsOf(root: RootStore, id: string | null | undefined) {
    const ordered = orderedProjects(root);
    const index = ordered.findIndex(project => project.id === id);
    return {
        previous: index < 0 ? undefined : ordered[index - 1]?.id,
        next: index < 0 ? undefined : ordered[index + 1]?.id,
    };
}

function previewStateOf(root: RootStore, id: string | undefined): ProjectState | undefined {
    if (!id) return undefined;
    return root.activePlaceBinding?.(id)?.state ?? root.projectState(id);
}

function PrepareWorktrees({ onRead }: { onRead: (id: string, data: SidebarWorktrees | undefined) => void }) {
    const project = useProjectState();
    const ui = useProjectUi();
    const data = useSidebarWorktrees(ui.groupByWorktree);
    useEffect(() => {
        onRead(project.id, data);
        return () => onRead(project.id, undefined);
    }, [project.id, data, onRead]);
    return null;
}

function Preview({
    project,
    info,
    covered,
    worktrees,
    bindings,
    machineChoices,
}: {
    project: ProjectState;
    info?: ProjectInfo;
    covered: boolean;
    worktrees?: SidebarWorktrees;
    bindings?: ReturnType<RootStore['projectBindings']>;
    machineChoices?: ReturnType<RootStore['spaceMachineChoices']>;
}) {
    const ui = useProjectUi();
    const chats = visibleChats([...project.chats.values()], ui.chatOrder);
    const selection = resolveSelection(
        project.chats,
        chats,
        project.runs,
        ui.chatId,
        ui.runId,
        ui.draft,
        !!ui.checkout
    );
    const missing = new Set(info?.folders.filter(isFolderMissing).map(folder => folder.folderId));

    return (
        <AgentList
            selection={selection}
            chats={chats}
            missing={missing}
            isCovered={covered}
            projectInfo={info}
            sidebarWorktrees={worktrees?.worktrees}
            unsettledWorkspaces={worktrees?.unsettledWorkspaces}
            bindings={bindings}
            machineChoices={machineChoices}
            preview
        />
    );
}

/**
 * The selected panel and its immediate neighbors share a viewport, while the main screen keeps its selection. The plate, its edge and the dots
 * under the lists are drawn once, outside the track, so they stay put while the lists slide.
 */
export function ProjectSidebar({
    children,
    info,
    covered,
}: {
    children: ReactNode;
    info: ReadonlyMap<string, ProjectInfo>;
    covered: boolean;
}) {
    const root = useRootStore();
    const current = useProjectState();
    const navList = root.shownProjects ?? root.projects;
    const currentNavId = navList.some(project => project.id === current.id)
        ? current.id
        : (root.selectedProjectId ?? current.id);
    const { previous, next } = neighborsOf(root, currentNavId);
    const [, refresh] = useState(0);
    const [offset, setOffset] = useState(0);
    const [settling, setSettling] = useState(false);
    const [previewSide, setPreviewSide] = useState(0);
    const worktrees = useRef(new Map<string, SidebarWorktrees>());
    const previewId = useRef<string | undefined>(undefined);
    const previewSpaceId = previewSide === -1 ? previous : previewSide === 1 ? next : undefined;
    previewId.current = previewStateOf(root, previewSpaceId)?.id;
    const shown = useRef<string | undefined>(undefined);
    const viewport = useRef<HTMLDivElement>(null);
    const track = useRef<HTMLDivElement>(null);
    const swipe = useRef<ReturnType<typeof attachHorizontalSwipe> | undefined>(undefined);
    // The animation after a release, until it commits or a new gesture picks it up.
    const settle = useRef<{ direction: number; target: string | undefined } | undefined>(undefined);
    // The project this component selected itself (a commit, or a new gesture finishing the one it interrupted): its
    // arrival is not a change from elsewhere, so it must not cancel a gesture that has already begun.
    const own = useRef<string | undefined>(undefined);
    const target = useRef(0);
    const commitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const currentId = currentNavId;
    const orderKey = navList.map(project => `${project.id}:${project.personal ? 1 : 0}`).join('\u0000');
    const rememberWorktrees = useCallback((id: string, data: SidebarWorktrees | undefined) => {
        if (worktrees.current.get(id) === data) return;
        if (data) worktrees.current.set(id, data);
        else worktrees.current.delete(id);
        if (previewId.current === id) refresh(value => value + 1);
    }, []);

    useEffect(() => {
        if (previous) root.prepareProject(previous);
        if (next) root.prepareProject(next);
        refresh(value => value + 1);
    }, [root, previous, next]);

    const place = useCallback((value: number, animate: boolean) => {
        target.current = value;
        setOffset(value);
        setSettling(animate);
    }, []);
    const rest = useCallback(() => {
        clearTimeout(commitTimer.current);
        settle.current = undefined;
        shown.current = undefined;
        place(0, false);
        setPreviewSide(0);
    }, [place]);

    useEffect(() => {
        const mine = own.current === currentId;
        own.current = undefined;
        if (mine) return;
        // The selection or the order changed from elsewhere: drop whatever was in flight.
        swipe.current?.cancel();
        rest();
    }, [currentId, orderKey, rest]);

    useEffect(() => {
        const node = viewport.current;
        if (!node) return;
        const width = () => node.clientWidth || 270;
        const ready = (id: string | undefined) => {
            const state = previewStateOf(root, id);
            // Worktree details are optional for the selected panel too. A failed read must not
            // prevent reaching a project; the preview can fill them in when the read succeeds.
            return state?.status === 'ready' || state?.status === 'failed';
        };
        const neighbor = (x: number) => {
            const around = neighborsOf(root, root.selectedProjectId);
            return x > 0 ? around.previous : around.next;
        };
        /** Where the track is on screen now, mid-animation included. */
        const visible = () => {
            const transform = track.current ? getComputedStyle(track.current).transform : 'none';
            if (!transform || transform === 'none' || typeof DOMMatrixReadOnly === 'undefined') return target.current;
            try {
                return new DOMMatrixReadOnly(transform).m41;
            } catch {
                return target.current;
            }
        };
        const settleTo = (direction: number, id: string | undefined) => {
            clearTimeout(commitTimer.current);
            settle.current = { direction, target: id };
            place(direction * width(), true);
            const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
            const from = root.selectedProjectId;
            commitTimer.current = setTimeout(
                () => {
                    const pending = settle.current;
                    if (
                        direction &&
                        id &&
                        root.selectedProjectId === from &&
                        (root.shownProjects ?? root.projects).some(project => project.id === id)
                    ) {
                        own.current = id;
                        // The list is already in place: it comes to rest with the switch, which the window may apply a
                        // frame later, while the chat fades over. Until then the switch is still pending, and a gesture
                        // that begins meanwhile finishes it itself; then this one must not move the list again.
                        root.selectProject(id, { after: () => settle.current === pending && rest() });
                        return;
                    }
                    rest();
                },
                reduced ? 0 : 200
            );
        };
        const controller = attachHorizontalSwipe(node, {
            start() {
                const interrupted = settle.current;
                if (!interrupted) return 0;
                // Catch the content where the animation has it, and finish its switch now.
                clearTimeout(commitTimer.current);
                settle.current = undefined;
                const at = visible();
                const { direction, target: id } = interrupted;
                if (direction && id && (root.shownProjects ?? root.projects).some(project => project.id === id)) {
                    own.current = id;
                    shown.current = undefined;
                    // The fingers are already moving the new project's list: no frame may pass before it is drawn.
                    root.selectProject(id, { instant: true });
                    return at - direction * width();
                }
                return at;
            },
            move(x) {
                const id = neighbor(x);
                const reachable = ready(id);
                shown.current = reachable ? id : undefined;
                setPreviewSide(reachable ? (x > 0 ? -1 : 1) : 0);
                place(
                    reachable ? Math.max(-width(), Math.min(width(), x)) : Math.max(-32, Math.min(32, x * 0.15)),
                    false
                );
            },
            release(x, velocity) {
                const id = neighbor(x);
                const direction = swipeDecision(x, velocity, width());
                settleTo(direction && id && shown.current === id && ready(id) ? direction : 0, id);
            },
            cancel() {
                settleTo(0, undefined);
            },
        });
        swipe.current = controller;
        // A snap target is measured in pixels. If the sidebar is resized mid-gesture or
        // mid-animation, cancel it rather than committing at the old width.
        let lastWidth = node.clientWidth;
        const observer =
            typeof ResizeObserver === 'undefined'
                ? undefined
                : new ResizeObserver(() => {
                      if (node.clientWidth === lastWidth) return;
                      lastWidth = node.clientWidth;
                      controller.cancel();
                      rest();
                  });
        observer?.observe(node);
        return () => {
            observer?.disconnect();
            controller.dispose();
            swipe.current = undefined;
            clearTimeout(commitTimer.current);
        };
    }, [root, place, rest]);

    const panel = (id: string | undefined, side: number) => {
        const project = previewStateOf(root, id);
        if (previewSide !== side || !project || project.status === 'loading') return null;
        const bindings = id ? root.projectBindings?.(id) : undefined;
        const machineChoices = id ? root.spaceMachineChoices?.(id) : undefined;
        return (
            <div className={styles.panel} style={{ left: `${side * 100}%` }} inert aria-hidden="true">
                {project.status === 'failed' ? (
                    <Unreachable message={project.error} onRetry={() => {}} />
                ) : (
                    <ProjectProvider value={project}>
                        <Preview
                            project={project}
                            info={info.get(project.id)}
                            covered={covered}
                            worktrees={worktrees.current.get(project.id)}
                            bindings={bindings && bindings.length > 0 ? bindings : undefined}
                            machineChoices={machineChoices}
                        />
                    </ProjectProvider>
                )}
            </div>
        );
    };
    return (
        <Panel side="left" className={covered ? styles.covered : undefined}>
            <div className={styles.viewport} ref={viewport} data-project-sidebar>
                {[previous, next].map(id => {
                    const project = previewStateOf(root, id);
                    return project && project.status === 'ready' && !project.backendOnly ? (
                        <ProjectProvider key={id} value={project}>
                            <PrepareWorktrees onRead={rememberWorktrees} />
                        </ProjectProvider>
                    ) : null;
                })}
                <div
                    ref={track}
                    className={styles.track}
                    style={{
                        transform: `translateX(${offset}px)`,
                        transition: settling ? 'transform 200ms ease-out' : 'none',
                    }}
                >
                    {panel(previous, -1)}
                    <div className={styles.panel}>{children}</div>
                    {panel(next, 1)}
                </div>
            </div>
            <div className={styles.footer} data-sidebar-footer>
                <div className={styles.footerStart}>
                    <HiddenFoldersButton />
                </div>
                <div className={styles.footerCenter}>{spaceSwitcher.mode === 'selector' && <ProjectDots />}</div>
                <div className={styles.footerEnd}>
                    <ArchivedChatsButton />
                </div>
            </div>
        </Panel>
    );
}

const ArchivedChatsButton = observer(function ArchivedChatsButton() {
    const root = useRootStore();
    const current = useProjectState();
    const [archiveOpen, setArchiveOpen] = useState(false);
    const archiveButton = useRef<HTMLButtonElement>(null);

    const activeState =
        (typeof root.activePlaceBinding === 'function' ? root.activePlaceBinding(current.id)?.state : undefined) ??
        (current.backendOnly
            ? root.projectBindings?.(current.id).find(binding => binding.state && !binding.state.backendOnly)?.state
            : current) ??
        current;
    const canShowArchive = Boolean(activeState && !activeState.backendOnly);
    const archivedChats = canShowArchive ? archivedChatsOf(activeState) : [];

    useEffect(() => {
        setArchiveOpen(false);
    }, [current.id]);

    return (
        <>
            <Button
                ref={archiveButton}
                iconOnly
                size="sm"
                variant="filling"
                color="secondary"
                aria-label={m.desktop_space_open_archived_chats()}
                tooltip={m.desktop_settings_copy_archived_chats()}
                isDisabled={!canShowArchive}
                data-archived-chats-trigger
                data-open={archiveOpen || undefined}
                onPress={() => setArchiveOpen(open => !open)}
            >
                <Archive aria-hidden="true" />
            </Button>
            <SpaceArchivePopover
                projectState={canShowArchive ? activeState : undefined}
                chats={archivedChats}
                triggerRef={archiveButton}
                isOpen={archiveOpen}
                onOpenChange={setArchiveOpen}
                placement="top end"
            />
        </>
    );
});
