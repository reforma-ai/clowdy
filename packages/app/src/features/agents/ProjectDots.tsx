import * as m from '@clowdy/i18n/messages';
import { useLayoutEffect, useRef, useState } from 'react';

import { ProjectCard } from '../../shell/ProjectCard';
import { slotOfProject } from '../../shell/projectSwitch';
import { useRootStore } from '../../stores';
import styles from './ProjectDots.module.css';

/** A dot per space under the chat list, in menu order. One card follows the hovered or focused dot. */
export function ProjectDots() {
    const root = useRootStore();
    const nav = useRef<HTMLElement>(null);
    const position = useRef({ x: Number.NaN, y: Number.NaN });
    const [row, setRow] = useState<HTMLElement | null>(null);

    const list = root.shownProjects ?? root.projects;
    const groupStarts = new Set(root.shownProjectGroups.slice(1).map(group => group.projects[0]?.id));
    const selected = root.selectedProjectId;

    // More dots than fit scroll sideways: the one of the space on show stays in sight.
    useLayoutEffect(() => {
        const strip = nav.current;
        const dot = strip?.querySelector('[aria-current]');
        if (!strip || !dot || strip.scrollWidth <= strip.clientWidth) return;

        const bounds = strip.getBoundingClientRect();
        const { left, width } = dot.getBoundingClientRect();
        strip.scrollLeft += left + width / 2 - (bounds.left + bounds.width / 2);
    }, [selected, list.length]);

    if (list.length < 2) return null;

    const project = list.find(candidate => candidate.id === row?.dataset.projectDot);

    return (
        <nav
            ref={nav}
            className={styles.dots}
            aria-label={m.desktop_conversation_switch_space()}
            onPointerMove={event => {
                if (event.pointerType === 'touch') return;
                if (event.clientX === position.current.x && event.clientY === position.current.y) return;
                position.current = { x: event.clientX, y: event.clientY };
                setRow((event.target as Element).closest<HTMLElement>('[data-project-dot]'));
            }}
            onPointerLeave={() => {
                position.current = { x: Number.NaN, y: Number.NaN };
                setRow(null);
            }}
            onFocusCapture={event => {
                const target = event.target as Element;

                if (target.matches(':focus-visible')) setRow(target.closest<HTMLElement>('[data-project-dot]'));
            }}
            onBlurCapture={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setRow(null);
            }}
        >
            {list.map(candidate => (
                <button
                    key={candidate.id}
                    type="button"
                    className={styles.dot}
                    data-project-dot={candidate.id}
                    data-organization-start={groupStarts.has(candidate.id) || undefined}
                    data-hovered={row?.dataset.projectDot === candidate.id || undefined}
                    aria-label={candidate.name}
                    aria-current={candidate.id === selected ? 'true' : undefined}
                    onClick={() => root.selectProject(candidate.id)}
                >
                    <span />
                </button>
            ))}
            {project && row && nav.current && (
                <ProjectCard
                    project={project}
                    slot={slotOfProject(list, project)}
                    row={row}
                    anchor={nav.current}
                    placement="top"
                />
            )}
        </nav>
    );
}
