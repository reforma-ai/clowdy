import { PathText } from '@clowdy/components/PathText';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Folder } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useOptionalPlaceTransport } from '../daemon/usePlaceTransport';
import { CommandHotkey } from '../hotkeys/CommandHotkey';
import { ActivityIndicator } from '../shared/ActivityIndicator';
import { tildePath } from '../shared/displayPath';
import { homeFolder } from '../shared/homeFolder';
import { ProjectIcon } from '../shared/ProjectIcon';
import cardStyles from '../shared/SlidingCard.module.css';
import { placeCard } from '../shared/slidingCard';
import { useRootStore } from '../stores';
import { activitySummary } from './activitySummary';
import styles from './ProjectCard.module.css';
import { projectSwitchCommand } from './projectSwitch';

import type { Project } from '@clowdy/protocol';

/** A row of the project menu carries its project's id as `data-project-row`: the card finds the row it stands beside by it. */
const ROW = '[data-project-row]';

/** The popover of the menu, which the card stands beside. */
const FRAME = '[data-trigger="MenuTrigger"]';

/**
 * The row the card stands for while the menu is open: the one the pointer moved onto, or the one the keyboard is on, `null` before either and once the pointer is
 * away from the menu. It reads the pointer itself, as the plate under the rows does, and not a tooltip, which showed only now and then on these rows.
 */
export function useProjectRow(isOpen: boolean): HTMLElement | null {
    const [row, setRow] = useState<HTMLElement | null>(null);

    useEffect(() => {
        if (!isOpen) return;

        let frame = 0;
        let x = Number.NaN;
        let y = Number.NaN;

        const onPointerMove = (event: PointerEvent) => {
            // A finger does not hover: its press is for the row.
            if (event.pointerType === 'touch') return;

            // The browser repeats the pointer's position as the layout changes under it; only a pointer that moved takes the card back from the keyboard.
            if (event.clientX === x && event.clientY === y) return;

            x = event.clientX;
            y = event.clientY;

            const target = event.target instanceof Element ? event.target : null;
            const next = target?.closest<HTMLElement>(ROW);

            // Between two rows, or on the popover's padding, the card stays where it was.
            if (next) setRow(next);
            else if (!target?.closest(FRAME)) setRow(null);
        };

        // Moving the focus with the pointer draws no focus ring (`data-focus-visible`), so only the keys put the card on a row.
        const onFocusIn = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const next = document.querySelector<HTMLElement>(`${ROW}[data-focus-visible]`);

                if (next) setRow(next);
            });
        };

        document.addEventListener('pointermove', onPointerMove);
        document.addEventListener('focusin', onFocusIn);

        return () => {
            cancelAnimationFrame(frame);
            document.removeEventListener('pointermove', onPointerMove);
            document.removeEventListener('focusin', onFocusIn);
            setRow(null);
        };
    }, [isOpen]);

    return row;
}

/**
 * The card beside the menu, level with the row the pointer or the keyboard is on: the project's name and the keys that open it, and its folders, the
 * main one first, and its activity. Above the paginator the same card shows activity without folders. It stays mounted and slides as the hovered row changes.
 */
export function ProjectCard({
    project,
    slot,
    row,
    anchor,
    placement = 'right',
}: {
    project: Project;
    slot: number | undefined;
    row: HTMLElement;
    anchor?: HTMLElement;
    placement?: 'right' | 'top' | 'bottom';
}) {
    const cardRef = useRef<HTMLDivElement>(null);
    const { activity } = useRootStore();
    const status = activity.status;
    const space =
        status === 'ready' ? activity.spaces.find(candidate => candidate.projectId === project.id) : undefined;
    const counts = space && activity.countsForSpace(space);
    const label =
        status === 'loading'
            ? m.desktop_settings_activity_loading()
            : status === 'unavailable'
              ? m.desktop_settings_activity_unavailable()
              : counts && activitySummary(counts);
    const showFolders = placement !== 'top' && project.folders.length > 0;

    useLayoutEffect(() => {
        const card = cardRef.current;
        const frame = anchor ?? row.closest<HTMLElement>(FRAME);

        if (card && frame) placeCard(card, frame, row, placement, true);
    }, [row, project, anchor, placement, label]);

    // A menu with many projects scrolls, and the row goes with it.
    useEffect(() => {
        const follow = () => {
            const card = cardRef.current;
            const frame = anchor ?? row.closest<HTMLElement>(FRAME);

            if (card && frame) placeCard(card, frame, row, placement, false);
        };

        document.addEventListener('scroll', follow, true);
        window.addEventListener('resize', follow);
        // The paginator's marker changes width during hover, so follow its moving centre too.
        const observer =
            placement === 'top' && typeof ResizeObserver !== 'undefined'
                ? new ResizeObserver(() => {
                      const card = cardRef.current;
                      if (card && anchor) placeCard(card, anchor, row, placement, true);
                  })
                : undefined;
        observer?.observe(row);

        return () => {
            observer?.disconnect();
            document.removeEventListener('scroll', follow, true);
            window.removeEventListener('resize', follow);
        };
    }, [row, anchor, placement]);

    const transport = useOptionalPlaceTransport({ projectId: project.id });
    const home = homeFolder.forTransport(transport);

    return createPortal(
        <div
            ref={cardRef}
            className={cn(cardStyles.card, styles.card, placement === 'top' && styles.compactCard)}
            data-project-card=""
            data-placement={placement}
            aria-hidden="true"
        >
            <div className={styles.head}>
                <Text as="p" variant="sm" weight="medium" className={styles.name}>
                    {placement === 'top' && <ProjectIcon project={project} />}
                    {project.name}
                </Text>
                {slot !== undefined && <CommandHotkey id={projectSwitchCommand(slot)} />}
            </div>
            {(showFolders || label) && (
                <div className={styles.rows}>
                    {showFolders && (
                        <ul className={styles.folders}>
                            {project.folders.map(folder => (
                                <li key={folder.id} className={styles.folder}>
                                    <span className={styles.icon}>
                                        <Folder />
                                    </span>
                                    <Text variant="sm" color="secondary" className={styles.path}>
                                        <PathText path={tildePath(folder.path, home)} emphasizeName={false} />
                                    </Text>
                                </li>
                            ))}
                        </ul>
                    )}
                    {label && (
                        <div className={styles.activity} data-card-activity="">
                            {counts && (
                                <span className={styles.mark}>
                                    <ActivityIndicator
                                        working={counts.working > 0}
                                        unread={counts.unread > 0}
                                        attention={counts.attention > 0}
                                    />
                                </span>
                            )}
                            <Text variant="sm" color="secondary">
                                {label}
                            </Text>
                        </div>
                    )}
                </div>
            )}
        </div>,
        document.body
    );
}
