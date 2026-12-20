import { Button } from '@clowdy/components/Button';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from '@clowdy/components/Resizable';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';
import { Vsc } from '@clowdy/icons/14';
import { turnScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import {
    type KeyboardEvent,
    type PointerEvent,
    type ReactNode,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useFolderGit } from '../openWith';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { ChangesList, type ChangesListHandle } from './ChangesList';
import { ChangesSidebar } from './ChangesSidebar';
import { ChangesToolbar } from './ChangesToolbar';
import styles from './ChangesView.module.css';
import { resolveRemoteRepository } from './forgeWords';
import { CHANGES_READING_MIN_WIDTH, CHANGES_SIDEBAR_MIN_WIDTH } from './layout';
import { placeChangesOf } from './PlaceChanges';
import { changesSidebarLayout } from './sidebarLayout';
import { useBoxWidth } from './useBoxWidth';
import { useGitFacts } from './useGitFacts';

import type { Chat, ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

const OVERLAY_SELECTOR = '[data-modal-clickout-layer], [data-modal-window], [data-modal-overlay]';

function hasOpenOverlay(): boolean {
    return document.querySelector(OVERLAY_SELECTOR) !== null;
}

function isEditingInside(el: HTMLElement | null): boolean {
    const active = document.activeElement;
    if (!el || !active || !el.contains(active)) return false;
    return (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active.hasAttribute('contenteditable')
    );
}

function containsPoint(el: HTMLElement | null, x: number, y: number): boolean {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * The button that shows and hides the sidebar. It stays directly to the left of the panel close button in both states,
 * at the end of the reading toolbar while hidden and at the end of the sidebar header while shown, matching the file tree toggle.
 */
function SidebarToggle({
    open,
    preview = false,
    onPress,
}: {
    open: boolean;
    preview?: boolean;
    onPress: (pointerType?: string) => void;
}) {
    return (
        <Button
            variant="filling"
            color="secondary"
            size="sm"
            iconOnly
            aria-label={m.desktop_workspace_source_control()}
            tooltip={
                open ? m.desktop_workspace_hide_source_control_text() : m.desktop_workspace_show_source_control_text()
            }
            tooltipPlacement="bottom"
            tooltipDisabled={preview}
            isPressed={open}
            data-sidebar-toggle=""
            onPress={event => {
                const root = (event.target as Element).closest(`.${styles.root}`);
                onPress(event.pointerType);

                if (event.pointerType === 'keyboard')
                    requestAnimationFrame(() => root?.querySelector<HTMLElement>('[data-sidebar-toggle]')?.focus());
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
            <ResizableHandle aria-label={m.desktop_workspace_resize_the_sidebar()} />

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
 * choice, as the file tree's are. Hovering the Source control toggle while collapsed reveals a floating preview below the toolbar.
 */
type ChangesViewProps = {
    projectId: ProjectId;
    place: Place;
    chat?: Pick<Chat, 'id' | 'lastRun'>;
};

export function ChangesView(props: ChangesViewProps) {
    return <NativeChangesView {...props} />;
}

const NativeChangesView = observer(function NativeChangesView({ projectId, place, chat }: ChangesViewProps) {
    const transport = usePlaceTransport();
    const facts = useGitFacts(projectId, place);
    const git = useFolderGit(projectId, place.folder.id, place.workspace);
    const repository = resolveRemoteRepository(git, facts?.provider);
    const model = useMemo(() => (facts ? placeChangesOf(transport, facts) : undefined), [transport, facts]);
    const sidebar = usePanelRef();
    const list = useRef<ChangesListHandle>(null);
    const previewRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLDivElement>(null);
    const pointer = useRef<{ x: number; y: number } | undefined>(undefined);
    const id = useId();
    const [boxRef, width] = useBoxWidth();
    // A group built in a box that has no width yet lays itself out at that width, which squeezes the sidebar to its narrowest and leaves it there once the box grows: it is built when
    // the box has a width, and stays built.
    const [sized, setSized] = useState(false);
    const [preview, setPreview] = useState(false);
    const suppressPeek = useRef(false);
    const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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

    useEffect(() => () => clearTimeout(leaveTimer.current), []);

    const scheduleLeave = useCallback(() => {
        clearTimeout(leaveTimer.current);
        leaveTimer.current = setTimeout(() => {
            if (hasOpenOverlay() || isEditingInside(previewRef.current)) return;
            setPreview(false);
        }, 180);
    }, []);

    const { open } = changesSidebarLayout;
    useEffect(() => {
        if (open || !preview) return;

        let hadOverlay = hasOpenOverlay();
        const maybeLeaveFromPoint = (x: number, y: number) => {
            if (hasOpenOverlay() || isEditingInside(previewRef.current)) return;
            const box = previewRef.current?.getBoundingClientRect();
            if (!box || (box.width === 0 && box.height === 0)) return;
            if (!containsPoint(previewRef.current, x, y) && !containsPoint(triggerRef.current, x, y)) {
                scheduleLeave();
            } else {
                clearTimeout(leaveTimer.current);
            }
        };

        const onPointer = (event: globalThis.PointerEvent) => {
            pointer.current = { x: event.clientX, y: event.clientY };
        };
        window.addEventListener('pointermove', onPointer, { passive: true, capture: true });
        window.addEventListener('pointerdown', onPointer, { passive: true, capture: true });

        const previewEl = previewRef.current;
        const onFocusOut = () => {
            requestAnimationFrame(() => {
                if (pointer.current) maybeLeaveFromPoint(pointer.current.x, pointer.current.y);
            });
        };
        previewEl?.addEventListener('focusout', onFocusOut);

        const observer = new MutationObserver(() => {
            const nowOverlay = hasOpenOverlay();
            if (nowOverlay) {
                clearTimeout(leaveTimer.current);
            } else if (hadOverlay && pointer.current) {
                maybeLeaveFromPoint(pointer.current.x, pointer.current.y);
            }
            hadOverlay = nowOverlay;
        });
        observer.observe(document.body, { childList: true });

        return () => {
            window.removeEventListener('pointermove', onPointer, true);
            window.removeEventListener('pointerdown', onPointer, true);
            previewEl?.removeEventListener('focusout', onFocusOut);
            observer.disconnect();
        };
    }, [open, preview, scheduleLeave]);

    if (!model) return null;

    const peek = (event: PointerEvent) => {
        if (event.pointerType !== 'mouse' || suppressPeek.current) return;
        pointer.current = { x: event.clientX, y: event.clientY };
        clearTimeout(leaveTimer.current);
        setPreview(true);
    };
    const leave = () => {
        suppressPeek.current = false;
        scheduleLeave();
    };
    const toggleSidebar = (pointerType?: string) => {
        suppressPeek.current = open && pointerType === 'mouse';
        clearTimeout(leaveTimer.current);
        setPreview(false);
        changesSidebarLayout.toggle();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape' && preview && !hasOpenOverlay()) {
            setPreview(false);
        }
    };

    return (
        <div ref={boxRef} className={styles.root} onKeyDown={handleKeyDown}>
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
                        data-changes-reading=""
                    >
                        <ChangesToolbar
                            model={model}
                            repository={repository}
                            end={
                                !open ? (
                                    <>
                                        <div
                                            ref={triggerRef}
                                            className={styles.peekTrigger}
                                            onPointerEnter={peek}
                                            onPointerLeave={leave}
                                        >
                                            <SidebarToggle open={false} preview={preview} onPress={toggleSidebar} />
                                        </div>
                                        <ClosePanelButton />
                                    </>
                                ) : undefined
                            }
                        />
                        <ChangesList ref={list} model={model} place={place} />
                    </ResizablePanel>

                    <Show when={open}>
                        <Sidebar panelRef={sidebar} width={changesSidebarLayout.width}>
                            <ChangesSidebar
                                model={model}
                                place={place}
                                projectId={projectId}
                                chatId={chat?.id}
                                toggle={
                                    <>
                                        <SidebarToggle open onPress={toggleSidebar} />
                                        <ClosePanelButton />
                                    </>
                                }
                            />
                        </Sidebar>
                    </Show>
                </ResizablePanelGroup>
                {!open && preview && (
                    <div
                        ref={previewRef}
                        className={styles.preview}
                        style={{ width: changesSidebarLayout.width }}
                        onPointerEnter={peek}
                        onPointerLeave={leave}
                    >
                        <ChangesSidebar
                            model={model}
                            place={place}
                            projectId={projectId}
                            chatId={chat?.id}
                            toggle={null}
                            floating
                        />
                    </div>
                )}
            </Show>
        </div>
    );
});
