import { Button } from '@clowdy/components/Button';
import { Plus } from '@clowdy/icons/14';
import { useLayoutEffect, useRef, useState } from 'react';

import { ActivityIndicator } from '../../shared/ActivityIndicator';
import { ProjectIcon } from '../../shared/ProjectIcon';
import { RailItem } from '../../shared/RailItem';
import { ProjectCard } from '../../shell/ProjectCard';
import { slotOfProject } from '../../shell/projectSwitch';
import { useRootStore } from '../../stores';
import { connectionName } from '../backends/backendsView';
import { keyOf } from '../backends/sharedSpaceDirectory';
import { railLabels } from '../sidePanel/railLabelsPreference';
import styles from './SpaceSwitcher.module.css';

/** Space navigation stays in the same order as the selector and swipe gesture. */
export function SpaceSwitcher({ vertical = false }: { vertical?: boolean }) {
    const root = useRootStore();
    const list = useRef<HTMLDivElement>(null);
    const rail = useRef<HTMLElement>(null);
    const [cardRow, setCardRow] = useState<HTMLElement | null>(null);
    const projects = [
        ...root.navigationProjects.filter(project => project.personal),
        ...root.navigationProjects.filter(project => !project.personal),
    ];
    // The tabs hold one space and nothing says there can be more: a plus after it opens the place where a space is added.
    const offersAdding = !vertical && !projects.some(project => !project.personal);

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

    return (
        <nav
            ref={rail}
            className={vertical ? styles.rail : styles.tabs}
            aria-label="Switch space"
            onPointerMove={event => {
                if (vertical) setCardRow((event.target as Element).closest<HTMLElement>('[data-space-card-row]'));
            }}
            onPointerLeave={() => setCardRow(null)}
            onFocusCapture={event => {
                if (vertical) setCardRow((event.target as Element).closest<HTMLElement>('[data-space-card-row]'));
            }}
            onBlurCapture={event => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setCardRow(null);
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
                        activity?.working && 'Agents working',
                        activity?.unread && 'Unseen completed chats',
                        activity?.attention && 'Waiting for you',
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
                            variant="filling"
                            size="sm"
                            iconOnly
                            isPressed={project.id === root.selectedProjectId}
                            aria-label={label}
                            aria-current={project.id === root.selectedProjectId ? 'page' : undefined}
                            tooltip={name}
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
                        aria-label="Manage spaces"
                        tooltip="Manage spaces"
                        tooltipPlacement="bottom"
                        onPress={() => root.ui.openProjectSettings()}
                    >
                        <Plus aria-hidden />
                    </Button>
                )}
                {vertical && (
                    <RailItem
                        label="Spaces"
                        ariaLabel="Manage spaces"
                        icon={Plus}
                        size={14}
                        showLabel={railLabels.shown}
                        current={false}
                        tooltip="Manage spaces"
                        onPress={() => root.ui.openProjectSettings()}
                    />
                )}
            </div>
            {vertical &&
                cardRow &&
                rail.current &&
                (() => {
                    const project = projects.find(candidate => candidate.id === cardRow.dataset.spaceCardRow);
                    return project ? (
                        <ProjectCard
                            project={project}
                            slot={slotOfProject(root.projects, project)}
                            row={cardRow}
                            anchor={rail.current}
                        />
                    ) : null;
                })()}
        </nav>
    );
}
