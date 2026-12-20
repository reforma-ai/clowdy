import { Button } from '@clowdy/components/Button';
import { Menu } from '@clowdy/components/List';
import { Popover, useContextMenu } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { ActivityIndicator } from '../../shared/ActivityIndicator';
import { SWIPE_OVERLAYS } from '../../shared/overlays';
import { ProjectIcon } from '../../shared/ProjectIcon';
import { RailItem } from '../../shared/RailItem';
import { ProjectCard } from '../../shell/ProjectCard';
import { slotOfProject } from '../../shell/projectSwitch';
import { useRootStore } from '../../stores';
import { connectionName } from '../backends/backendsView';
import { keyOf } from '../backends/sharedSpaceDirectory';
import { openChat } from '../chats/archiveChat';
import { railLabels } from '../sidePanel/railLabelsPreference';
import { archivedChatsOf, SpaceArchivePopover, SpaceMenuItems } from './SpaceMenu';
import styles from './SpaceSwitcher.module.css';

import type { ProjectId } from '@clowdy/protocol';

/** Space navigation stays in the same order as the selector and swipe gesture. */
export function SpaceSwitcher({ vertical = false }: { vertical?: boolean }) {
    const root = useRootStore();
    const list = useRef<HTMLDivElement>(null);
    const rail = useRef<HTMLElement>(null);
    const position = useRef({ x: Number.NaN, y: Number.NaN });
    const [cardRow, setCardRow] = useState<HTMLElement | null>(null);
    const contextMenu = useContextMenu();
    const { close: closeContextMenu } = contextMenu;
    const [menuProjectId, setMenuProjectId] = useState<ProjectId | null>(null);
    const [archiveProjectId, setArchiveProjectId] = useState<ProjectId | null>(null);
    const archiveTriggerRef = useRef<Element | null>(null);
    const restoreMenuFocus = useRef(false);
    const projects = [
        ...root.navigationProjects.filter(project => project.personal),
        ...root.navigationProjects.filter(project => !project.personal),
    ];
    // The tabs hold one space and nothing says there can be more: a plus after it opens the place where a space is added.
    const offersAdding = !vertical && !projects.some(project => !project.personal);
    const menuProject = menuProjectId ? projects.find(candidate => candidate.id === menuProjectId) : undefined;
    const menuShared = menuProject ? root.sharedSpaces.some(item => keyOf(item) === menuProject.id) : false;
    const archiveProject = archiveProjectId ? root.projectState(archiveProjectId) : undefined;
    const archiveChats = archiveProject ? archivedChatsOf(archiveProject) : [];
    const archiveError =
        archiveProject?.status === 'failed' ? archiveProject.error || "Couldn't load archived chats" : undefined;
    const overlayOpen = contextMenu.isOpen || archiveProjectId !== null || root.ui.settingsOpen;

    useEffect(() => closeContextMenu, [closeContextMenu]);

    useEffect(() => {
        if (overlayOpen) setCardRow(null);
    }, [overlayOpen]);

    useEffect(() => {
        if (contextMenu.isOpen && !menuProject) {
            closeContextMenu();
            setMenuProjectId(null);
        }
    }, [contextMenu.isOpen, menuProject, closeContextMenu]);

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
                if (inner.left < outer.left) viewport.scrollLeft -= outer.left - inner.left;
                else if (inner.right > outer.right) viewport.scrollLeft += inner.right - outer.right;
            }
        };
        reveal();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(reveal);
        observer.observe(viewport);
        return () => observer.disconnect();
    }, [root.selectedProjectId, projects.length, vertical]);

    const openContextMenuFor = (row: HTMLElement, x: number, y: number) => {
        const projectId = row.dataset.spaceCardRow;
        if (!projectId) return;
        archiveTriggerRef.current = row.querySelector('button') ?? row;
        setCardRow(null);
        setMenuProjectId(projectId);
        contextMenu.openAt(x, y, row.ownerDocument);
    };

    return (
        <nav
            ref={rail}
            className={vertical ? styles.rail : styles.tabs}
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
                if (overlayOpen || document.querySelector(SWIPE_OVERLAYS)) return;
                setCardRow((event.target as Element).closest<HTMLElement>('[data-space-card-row]'));
            }}
            onBlurCapture={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setCardRow(null);
            }}
            onContextMenu={event => {
                const row = (event.target as Element).closest<HTMLElement>('[data-space-card-row]');
                if (!row) return;
                event.preventDefault();
                openContextMenuFor(row, event.clientX, event.clientY);
            }}
            onKeyDown={event => {
                if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                const row = (event.target as Element).closest<HTMLElement>('[data-space-card-row]');
                if (!row) return;
                event.preventDefault();
                event.stopPropagation();
                const rect = (row.querySelector('button') ?? row).getBoundingClientRect();
                openContextMenuFor(row, rect.left, rect.bottom);
            }}
        >
            <div ref={list} className={styles.items}>
                {projects.map(project => {
                    const activity =
                        root.activity.status === 'ready'
                            ? root.activity.spaces.find(space => space.projectId === project.id)
                            : undefined;
                    const shared = root.sharedSpaces.find(item => keyOf(item) === project.id);
                    const name = shared ? `${project.name} — ${connectionName(shared.connection)}` : project.name;
                    const label = [
                        name,
                        activity?.working && m.desktop_conversation_agents_working(),
                        activity?.unread && m.desktop_conversation_unseen_completed_chats(),
                        activity?.attention && m.desktop_conversation_waiting_for_you(),
                    ]
                        .filter(Boolean)
                        .join(', ');
                    if (vertical) {
                        return (
                            <div key={project.id} className={styles.railRow} data-space-card-row={project.id}>
                                <RailItem
                                    key={project.id}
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
                                    current={project.id === root.selectedProjectId}
                                    tooltip={shared ? name : null}
                                    onPress={() => root.selectProject(project.id)}
                                />
                            </div>
                        );
                    }
                    return (
                        <Button
                            key={project.id}
                            className={styles.item}
                            data-space-card-row={project.id}
                            variant="filling"
                            size="sm"
                            iconOnly
                            isPressed={project.id === root.selectedProjectId}
                            aria-label={label}
                            aria-current={project.id === root.selectedProjectId ? 'page' : undefined}
                            tooltip={shared ? name : undefined}
                            tooltipPlacement="bottom"
                            onPress={() => root.selectProject(project.id)}
                        >
                            <ProjectIcon project={project} />
                            <span className={styles.activity}>
                                <ActivityIndicator
                                    working={!!activity?.working}
                                    unread={!!activity?.unread}
                                    attention={!!activity?.attention}
                                />
                            </span>
                        </Button>
                    );
                })}
                {offersAdding && (
                    <Button
                        variant="filling"
                        size="sm"
                        iconOnly
                        aria-label={m.desktop_conversation_manage_spaces()}
                        tooltip={m.desktop_conversation_manage_spaces()}
                        tooltipPlacement="bottom"
                        onPress={() => root.ui.openProjectSettings()}
                    >
                        <Plus aria-hidden />
                    </Button>
                )}
                {vertical && (
                    <RailItem
                        label={m.desktop_conversation_spaces()}
                        ariaLabel="Manage spaces"
                        icon={Plus}
                        size={14}
                        showLabel={railLabels.shown}
                        current={false}
                        tooltip={m.desktop_conversation_manage_spaces()}
                        onPress={() => root.ui.openProjectSettings()}
                    />
                )}
            </div>
            {!overlayOpen &&
                cardRow &&
                rail.current &&
                (() => {
                    const project = projects.find(candidate => candidate.id === cardRow.dataset.spaceCardRow);
                    return project ? (
                        <ProjectCard
                            project={project}
                            slot={slotOfProject(root.navigationProjects, project)}
                            row={cardRow}
                            anchor={rail.current}
                            placement={vertical ? 'right' : 'bottom'}
                        />
                    ) : null;
                })()}
            {contextMenu.isOpen && menuProject && (
                <Popover
                    {...contextMenu.popoverProps}
                    onOpenChange={open => {
                        contextMenu.popoverProps.onOpenChange?.(open);
                        if (!open) {
                            setMenuProjectId(null);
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
                            aria-label={m.desktop_conversation_space_menu()}
                            size="sm"
                            onAction={() => {
                                restoreMenuFocus.current = false;
                                closeContextMenu();
                                setMenuProjectId(null);
                            }}
                        >
                            <SpaceMenuItems
                                project={menuProject}
                                shared={menuShared}
                                onArchive={() => {
                                    root.prepareProject(menuProject.id);
                                    setArchiveProjectId(menuProject.id);
                                }}
                            />
                        </Menu>
                    </div>
                </Popover>
            )}
            <SpaceArchivePopover
                projectState={archiveProject}
                chats={archiveChats}
                isLoading={archiveProject?.status === 'loading'}
                error={archiveError}
                triggerRef={archiveTriggerRef}
                isOpen={archiveProjectId !== null}
                onOpenChange={open => {
                    if (!open) setArchiveProjectId(null);
                }}
                placement={vertical ? 'right top' : 'bottom start'}
                className={styles.popover}
                onOpenChat={
                    archiveProject
                        ? chatId => {
                              void openChat(root, archiveProject, root.projectUi(archiveProject.id), chatId).then(
                                  () => {
                                      if (root.selectedProjectId !== archiveProject.id)
                                          root.selectProject(archiveProject.id);
                                  }
                              );
                          }
                        : undefined
                }
            />
        </nav>
    );
}
