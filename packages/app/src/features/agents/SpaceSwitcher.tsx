import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import * as m from '@clowdy/i18n/messages';
import { Plus, Sliders } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { ActivityIndicator } from '../../shared/ActivityIndicator';
import { SWIPE_OVERLAYS } from '../../shared/overlays';
import { ProjectIcon } from '../../shared/ProjectIcon';
import { RailItem } from '../../shared/RailItem';
import { ProjectCard } from '../../shell/ProjectCard';
import { openAddProject } from '../../shell/projectDialogs';
import { slotOfProject } from '../../shell/projectSwitch';
import { useRootStore } from '../../stores';
import { keyOf } from '../backends/sharedSpaceDirectory';
import { railLabels } from '../sidePanel/railLabelsPreference';
import { SpaceArchivePopover, SpaceMenuItems } from './SpaceMenu';
import styles from './SpaceSwitcher.module.css';

import type { ProjectId } from '@clowdy/protocol';
import type { ReactNode, Ref } from 'react';

/** Space navigation stays in the same order as the selector and swipe gesture. On a phone (`touch`) the tabs are larger. */
export function SpaceSwitcher({ vertical = false, touch = false }: { vertical?: boolean; touch?: boolean }) {
    const root = useRootStore();
    const list = useRef<HTMLDivElement>(null);
    const rail = useRef<HTMLElement>(null);
    const position = useRef({ x: Number.NaN, y: Number.NaN });
    const [cardRow, setCardRow] = useState<HTMLElement | null>(null);
    const contextMenu = useContextMenu();
    const { close: closeContextMenu } = contextMenu;
    const [menuTarget, setMenuTarget] = useState<{ kind: 'space'; projectId: ProjectId } | { kind: 'bar' } | null>(
        null
    );
    const [archiveProjectId, setArchiveProjectId] = useState<ProjectId | null>(null);
    const archiveTriggerRef = useRef<Element | null>(null);
    const restoreMenuFocus = useRef(false);
    const projects = root.shownProjects;
    const groupStarts = new Set(root.shownProjectGroups.slice(1).map(group => group.projects[0]?.id));
    const menuProject =
        menuTarget?.kind === 'space' ? projects.find(candidate => candidate.id === menuTarget.projectId) : undefined;
    const menuShared = menuProject ? root.allSharedSpaces.some(item => keyOf(item) === menuProject.id) : false;
    const archiveProject = archiveProjectId ? root.projectState(archiveProjectId) : undefined;
    const archiveError =
        archiveProject?.status === 'failed' ? archiveProject.error || "Couldn't load archived chats" : undefined;
    const overlayOpen = contextMenu.isOpen || archiveProjectId !== null || root.ui.settingsOpen;

    useEffect(() => closeContextMenu, [closeContextMenu]);

    useEffect(() => {
        if (overlayOpen) setCardRow(null);
    }, [overlayOpen]);

    useEffect(() => {
        if (contextMenu.isOpen && menuTarget?.kind === 'space' && !menuProject) {
            closeContextMenu();
            setMenuTarget(null);
        }
    }, [contextMenu.isOpen, menuTarget, menuProject, closeContextMenu]);

    useLayoutEffect(() => {
        const viewport = list.current;
        if (!viewport) return;
        const reveal = () => {
            const current = viewport.querySelector<HTMLElement>('[aria-current]');
            if (!current) return;
            const outer = viewport.getBoundingClientRect();
            const inner = current.getBoundingClientRect();
            if (vertical) {
                if (inner.top < outer.top) viewport.scrollTop -= outer.top - inner.top;
                else if (inner.bottom > outer.bottom) viewport.scrollTop += inner.bottom - outer.bottom;
            } else {
                // Under a finger the next space shows too, so there is something to press.
                const peek = touch ? inner.height : 0;
                if (inner.left - peek < outer.left) viewport.scrollLeft -= outer.left - inner.left + peek;
                else if (inner.right + peek > outer.right) viewport.scrollLeft += inner.right + peek - outer.right;
            }
        };
        reveal();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(reveal);
        observer.observe(viewport);
        return () => observer.disconnect();
    }, [root.selectedProjectId, projects.length, vertical, touch]);

    const openContextMenuFor = (row: HTMLElement, x: number, y: number) => {
        const projectId = row.dataset.spaceCardRow;
        if (!projectId) return;
        archiveTriggerRef.current = row.querySelector('button') ?? row;
        setCardRow(null);
        setMenuTarget({ kind: 'space', projectId });
        contextMenu.openAt(x, y, row.ownerDocument);
    };

    const openBarContextMenu = (trigger: Element | null, x: number, y: number, doc: Document) => {
        archiveTriggerRef.current = trigger;
        setCardRow(null);
        setMenuTarget({ kind: 'bar' });
        contextMenu.openAt(x, y, doc);
    };

    return (
        <nav
            ref={rail}
            className={vertical ? styles.rail : cn(styles.tabs, touch && styles.touch)}
            aria-label={m.desktop_conversation_switch_space()}
            onPointerMove={event => {
                if (event.pointerType === 'touch' || overlayOpen || document.querySelector(SWIPE_OVERLAYS)) return;
                if (event.clientX === position.current.x && event.clientY === position.current.y) return;
                position.current = { x: event.clientX, y: event.clientY };
                const target = event.target as Element;
                const next = target.closest<HTMLElement>('[data-space-card-row]');
                if (next) setCardRow(next);
                else if (target.closest('button') || !target.closest(`.${styles.items}`)) setCardRow(null);
            }}
            onPointerLeave={() => {
                position.current = { x: Number.NaN, y: Number.NaN };
                setCardRow(null);
            }}
            onFocusCapture={event => {
                // A press focuses the button too. The card is for the keyboard's focus: a finger has no way to put it away.
                if (!(event.target as Element).matches(':focus-visible')) return;
                if (overlayOpen || document.querySelector(SWIPE_OVERLAYS)) return;
                setCardRow((event.target as Element).closest<HTMLElement>('[data-space-card-row]'));
            }}
            onBlurCapture={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setCardRow(null);
            }}
            onContextMenu={event => {
                event.preventDefault();
                const target = event.target as Element;
                const row = target.closest<HTMLElement>('[data-space-card-row]');
                if (row) {
                    openContextMenuFor(row, event.clientX, event.clientY);
                    return;
                }
                openBarContextMenu(
                    target.closest('button') ?? rail.current,
                    event.clientX,
                    event.clientY,
                    event.currentTarget.ownerDocument
                );
            }}
            onKeyDown={event => {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                const target = event.target as Element;
                const row = target.closest<HTMLElement>('[data-space-card-row]');
                if (row) {
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = (row.querySelector('button') ?? row).getBoundingClientRect();
                    openContextMenuFor(row, rect.left, rect.bottom);
                    return;
                }
                const manage = target.closest<HTMLElement>('[data-space-bar-manage]');
                if (!manage) return;
                event.preventDefault();
                event.stopPropagation();
                const trigger = manage.querySelector('button') ?? manage;
                const rect = trigger.getBoundingClientRect();
                openBarContextMenu(trigger, rect.left, rect.bottom, event.currentTarget.ownerDocument);
            }}
        >
            <SpaceItems scrollRef={list} fadeEdges={touch && !vertical}>
                {projects.map(project => {
                    const current = project.id === root.selectedProjectId;
                    const activity =
                        root.activity.status === 'ready'
                            ? root.activity.spaces.find(space => space.projectId === project.id)
                            : undefined;
                    const label = [
                        project.name,
                        activity?.working && m.desktop_conversation_agents_working(),
                        activity?.unread && m.desktop_conversation_unseen_completed_chats(),
                        activity?.attention && m.desktop_conversation_waiting_for_you(),
                    ]
                        .filter(Boolean)
                        .join(', ');
                    return (
                        <Fragment key={project.id}>
                            {groupStarts.has(project.id) && <span aria-hidden className={styles.groupDivider} />}
                            {vertical ? (
                                <div className={styles.railRow} data-space-card-row={project.id}>
                                    <RailItem
                                        label={project.name}
                                        ariaLabel={label}
                                        glyph={
                                            <>
                                                <ProjectIcon project={project} />
                                                <span className={styles.activity}>
                                                    <ActivityIndicator
                                                        working={!!activity?.working}
                                                        unread={!!activity?.unread}
                                                        attention={!!activity?.attention}
                                                    />
                                                </span>
                                            </>
                                        }
                                        showLabel={railLabels.shown}
                                        current={current}
                                        tooltip={null}
                                        onPress={() => root.selectProject(project.id)}
                                    />
                                </div>
                            ) : (
                                <Button
                                    className={styles.item}
                                    data-space-card-row={project.id}
                                    variant="filling"
                                    size={touch ? 'md' : 'sm'}
                                    iconOnly
                                    isPressed={current}
                                    aria-label={label}
                                    aria-current={current ? 'page' : undefined}
                                    onPress={() => root.selectProject(project.id)}
                                >
                                    <span className={styles.glyph}>
                                        <ProjectIcon project={project} />
                                        <span className={styles.activity}>
                                            <ActivityIndicator
                                                working={!!activity?.working}
                                                unread={!!activity?.unread}
                                                attention={!!activity?.attention}
                                            />
                                        </span>
                                    </span>
                                </Button>
                            )}
                        </Fragment>
                    );
                })}
                {groupStarts.size > 0 && <span aria-hidden className={styles.groupDivider} />}
                {vertical ? (
                    <div className={styles.railRow} data-space-bar-manage="">
                        <RailItem
                            label={m.desktop_conversation_spaces()}
                            ariaLabel={m.desktop_conversation_manage_spaces()}
                            icon={Plus}
                            size={14}
                            showLabel={railLabels.shown}
                            current={false}
                            tooltip={m.desktop_conversation_manage_spaces()}
                            onPress={() => root.ui.openProjectSettings()}
                        />
                    </div>
                ) : (
                    <Button
                        className={styles.manage}
                        data-space-bar-manage=""
                        variant="filling"
                        size={touch ? 'md' : 'sm'}
                        iconOnly
                        aria-label={m.desktop_conversation_manage_spaces()}
                        tooltip={m.desktop_conversation_manage_spaces()}
                        tooltipPlacement="bottom"
                        onPress={() => root.ui.openProjectSettings()}
                    >
                        <Plus aria-hidden />
                    </Button>
                )}
            </SpaceItems>
            {!overlayOpen &&
                cardRow &&
                rail.current &&
                (() => {
                    const project = projects.find(candidate => candidate.id === cardRow.dataset.spaceCardRow);
                    return project ? (
                        <ProjectCard
                            project={project}
                            slot={slotOfProject(projects, project)}
                            row={cardRow}
                            anchor={rail.current}
                            placement={vertical ? 'right' : 'bottom'}
                        />
                    ) : null;
                })()}
            {contextMenu.isOpen && (menuTarget?.kind === 'bar' || menuProject) && (
                <Popover
                    {...contextMenu.popoverProps}
                    onOpenChange={open => {
                        contextMenu.popoverProps.onOpenChange?.(open);
                        if (!open) {
                            setMenuTarget(null);
                            if (restoreMenuFocus.current) {
                                restoreMenuFocus.current = false;
                                const target = archiveTriggerRef.current;
                                if (target instanceof HTMLElement) requestAnimationFrame(() => target.focus());
                            }
                        }
                    }}
                    placement="bottom start"
                    spacing="xs"
                    width={240}
                    className={styles.popover}
                >
                    <div
                        onKeyDownCapture={event => {
                            if (event.key === 'Escape' && event.currentTarget.contains(event.target as Node))
                                restoreMenuFocus.current = true;
                        }}
                    >
                        <Menu
                            aria-label={
                                menuTarget?.kind === 'bar'
                                    ? m.desktop_conversation_spaces()
                                    : m.desktop_conversation_space_menu()
                            }
                            size="sm"
                            onAction={() => {
                                restoreMenuFocus.current = false;
                                closeContextMenu();
                                setMenuTarget(null);
                            }}
                        >
                            {menuTarget?.kind === 'bar' ? (
                                <>
                                    <MenuItem
                                        id="add-space"
                                        text={m.desktop_add_space_action()}
                                        icon={<Plus />}
                                        onAction={() => {
                                            if (archiveTriggerRef.current instanceof HTMLElement)
                                                archiveTriggerRef.current.focus();
                                            openAddProject(root);
                                        }}
                                    />
                                    <MenuItem
                                        id="manage-spaces"
                                        text={m.desktop_settings_space_manage()}
                                        icon={<Sliders />}
                                        onAction={() => {
                                            if (archiveTriggerRef.current instanceof HTMLElement)
                                                archiveTriggerRef.current.focus();
                                            root.ui.openProjectSettings();
                                        }}
                                    />
                                </>
                            ) : (
                                menuProject && (
                                    <SpaceMenuItems
                                        project={menuProject}
                                        shared={menuShared}
                                        onArchive={() => {
                                            root.prepareProject(menuProject.id);
                                            setArchiveProjectId(menuProject.id);
                                        }}
                                    />
                                )
                            )}
                        </Menu>
                    </div>
                </Popover>
            )}
            <SpaceArchivePopover
                projectState={archiveProject}
                isLoading={archiveProject?.status === 'loading'}
                error={archiveError}
                triggerRef={archiveTriggerRef}
                isOpen={archiveProjectId !== null}
                onOpenChange={open => {
                    if (!open) setArchiveProjectId(null);
                }}
                placement={vertical ? 'right top' : 'bottom start'}
                className={styles.popover}
            />
        </nav>
    );
}

function SpaceItems({
    scrollRef,
    fadeEdges,
    children,
}: {
    scrollRef: Ref<HTMLDivElement>;
    fadeEdges: boolean;
    children: ReactNode;
}) {
    if (!fadeEdges) {
        return (
            <div ref={scrollRef} className={styles.items}>
                {children}
            </div>
        );
    }

    return (
        <Scrollable
            horizontal
            vertical={false}
            scrollbar={false}
            edgeFade
            className={styles.touchScroll}
            containerRef={scrollRef}
            contentClass={styles.items}
        >
            {children}
        </Scrollable>
    );
}
