import { GridList, GridListItem } from '@clowdy/components/List';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { Section } from './DetailSections';
import { SubtaskCard } from './SubtaskCard';
import styles from './SubtasksSection.module.css';
import { StatusIcon } from './status';
import { RollUpChip } from './TaskChips';
import { emptyDraft, nextDraft, type TaskDraft } from './taskDraft';
import { DEPTH_LIMIT_HINT } from './taskTree';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';
import type { Rollup } from './taskTree';

export interface SubtasksSectionProps {
    task: Pick<Task, 'id' | 'key'>;
    /** The tasks directly inside the task, in workflow status order and then number (`TaskTree.childrenOf`). */
    subtasks: readonly Task[];
    /** The work inside the task over everything below it, at any depth (`TaskTree.rollUp`). */
    rollUp: Rollup | undefined;
    statuses: readonly TaskStatus[];
    /** The task can hold tasks: it is not at the last level the daemon allows. */
    canHaveChildren: boolean;
    /** Opens a sub-task in the panel. */
    onOpen: (taskId: TaskId) => void;
    /** Makes a sub-task of the draft, inside this task; resolves to whether the daemon took it. A refusal is said by the caller, and the card keeps the draft. */
    onCreate: (draft: TaskDraft) => Promise<boolean>;
}

/** The card open under the list: the draft it holds, and the task it was opened for, so a card left open does not move to the next task the panel shows. */
interface OpenCard {
    taskId: TaskId;
    draft: TaskDraft;
    generation: number;
}

/**
 * The tasks directly inside the task, each with its status, key and title, which opens it; the work done below them at any depth in the header, and
 * "New sub-task", which opens the sub-task card in place under the list. The card makes a sub-task and stays, emptied, for the next one; Cancel or
 * Escape closes it. Every task has the section, so the first sub-task is made from here; one at the last level has the button off with the reason.
 */
export function SubtasksSection({
    task,
    subtasks,
    rollUp,
    statuses,
    canHaveChildren,
    onOpen,
    onCreate,
}: SubtasksSectionProps) {
    const [openCard, setOpenCard] = useState<OpenCard | null>(null);
    const [isPending, setIsPending] = useState(false);
    const createRow = useRef<HTMLDivElement>(null);
    const returnFocus = useRef(false);
    const card = openCard?.taskId === task.id ? openCard : null;

    // A card that closes hands the keyboard back to the button that opened it, which is drawn again once the card is gone.
    useEffect(() => {
        if (card || !returnFocus.current) return;

        returnFocus.current = false;

        // The list builds its rows a render after the one that puts the button back.
        const frame = requestAnimationFrame(() => createRow.current?.focus());

        return () => cancelAnimationFrame(frame);
    }, [card]);

    const open = () => setOpenCard({ taskId: task.id, draft: emptyDraft(statuses, task.id), generation: 0 });

    const close = () => {
        returnFocus.current = true;
        setOpenCard(null);
    };

    const create = async () => {
        if (!card || isPending) return;

        setIsPending(true);

        try {
            if (await onCreate(card.draft))
                setOpenCard(
                    current =>
                        current && { ...current, draft: nextDraft(current.draft), generation: current.generation + 1 }
                );
        } finally {
            setIsPending(false);
        }
    };

    return (
        <Section
            title={m.desktop_workspace_sub_tasks()}
            aside={rollUp && <RollUpChip rollUp={rollUp} taskKey={task.key} />}
        >
            {(subtasks.length > 0 || !card) && (
                <GridList aria-label={m.desktop_workspace_sub_tasks()} className={styles.list}>
                    {subtasks.map(subtask => {
                        const status = statuses.find(candidate => candidate.id === subtask.statusId);
                        return (
                            <GridListItem
                                key={subtask.id}
                                id={subtask.id}
                                text={`${subtask.key}  ${subtask.title}`}
                                icon={status && <StatusIcon category={status.category} />}
                                onAction={() => onOpen(subtask.id)}
                            />
                        );
                    })}
                    {!card && (
                        <GridListItem
                            ref={createRow}
                            id="create-subtask"
                            text={m.desktop_workspace_new_sub_task()}
                            icon={<Plus />}
                            isDisabled={!canHaveChildren}
                            description={!canHaveChildren ? DEPTH_LIMIT_HINT : undefined}
                            onAction={open}
                        />
                    )}
                </GridList>
            )}
            {card && (
                <SubtaskCard
                    draft={card.draft}
                    generation={card.generation}
                    submitLabel="Create"
                    isPending={isPending}
                    onChange={draft => setOpenCard(current => current && { ...current, draft })}
                    onSubmit={() => void create()}
                    onCancel={close}
                />
            )}
        </Section>
    );
}
