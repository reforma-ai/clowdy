import { Tooltip } from '@clowdy/components/Tooltip';
import { Plus } from '@clowdy/icons/14';
import { useLayoutEffect, useRef } from 'react';

import { ActivityIndicator } from '../../shared/ActivityIndicator';
import { ProjectIcon } from '../../shared/ProjectIcon';
import { RailItem } from '../../shared/RailItem';
import { useRootStore } from '../../stores';
import { railLabels } from '../sidePanel/railLabelsPreference';
import styles from './SpaceSwitcher.module.css';

/** Space navigation stays in the same order as the selector and swipe gesture. */
export function SpaceSwitcher({ vertical = false }: { vertical?: boolean }) {
    const root = useRootStore();
    const list = useRef<HTMLDivElement>(null);
    const projects = [
        ...root.projects.filter(project => project.personal),
        ...root.projects.filter(project => !project.personal),
    ];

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
    });

    return (
        <nav className={vertical ? styles.rail : styles.tabs} aria-label="Switch space">
            <div ref={list} className={styles.items}>
                {projects.map(project => {
                    const activity =
                        root.activity.status === 'ready'
                            ? root.activity.spaces.find(space => space.projectId === project.id)
                            : undefined;
                    const label = [
                        project.name,
                        activity?.working && 'Agents working',
                        activity?.unread && 'Unseen completed chats',
                        activity?.attention && 'Waiting for you',
                    ]
                        .filter(Boolean)
                        .join(', ');
                    if (vertical) {
                        return (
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
                                tooltip={project.name}
                                onPress={() => root.selectProject(project.id)}
                            />
                        );
                    }
                    return (
                        <Tooltip key={project.id} content={project.name} placement={vertical ? 'right' : 'bottom'}>
                            <button
                                type="button"
                                className={styles.item}
                                aria-label={label}
                                aria-current={project.id === root.selectedProjectId ? 'page' : undefined}
                                onClick={() => root.selectProject(project.id)}
                            >
                                <ProjectIcon project={project} />
                                <span className={styles.activity}>
                                    <ActivityIndicator
                                        working={!!activity?.working}
                                        unread={!!activity?.unread}
                                        attention={!!activity?.attention}
                                    />
                                </span>
                            </button>
                        </Tooltip>
                    );
                })}
            </div>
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
        </nav>
    );
}
