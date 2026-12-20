import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import styles from './SubtaskCard.module.css';
import { type DraftField, TaskComposer } from './TaskComposer';
import { canCreate, type TaskDraft } from './taskDraft';

/** A sub-task's pills: its parent is the task it is written under, and dependencies are set on the task itself once it is made. */
export const SUBTASK_FIELDS: readonly DraftField[] = ['status', 'priority', 'assignee', 'estimate', 'labels'];

export interface SubtaskCardProps {
    draft: TaskDraft;
    onChange: (draft: TaskDraft) => void;
    /** Changes each time the card is emptied for the next sub-task. */
    generation: number;
    /** What its button says: `Add sub-task` in the New task window, which only lists it, `Create` in the panel, which makes it. */
    submitLabel: string;
    isPending?: boolean;
    /** What went wrong with the last submit, under the pills. */
    error?: string;
    onSubmit: () => void;
    /** Closes the card, the draft with it: Cancel and Escape. */
    onCancel: () => void;
}

/** The plate a sub-task is written in, in place: the composer at the card's size, with Cancel and its action at the end. `Cmd+Enter` submits, `Escape` cancels. */
export function SubtaskCard({
    draft,
    onChange,
    generation,
    submitLabel,
    isPending = false,
    error,
    onSubmit,
    onCancel,
}: SubtaskCardProps) {
    const submit = () => {
        if (canCreate(draft) && !isPending) onSubmit();
    };

    return (
        <div className={styles.card}>
            <TaskComposer
                aria-label={m.desktop_workspace_new_sub_task()}
                variant="card"
                fields={SUBTASK_FIELDS}
                draft={draft}
                generation={generation}
                onChange={onChange}
                onSubmit={submit}
                onCancel={onCancel}
                foot={
                    <>
                        <Button size="sm" variant="filling" isDisabled={isPending} onPress={onCancel}>
                            {m.common_cancel()}
                        </Button>
                        <Button
                            size="sm"
                            variant="bordered"
                            isDisabled={!canCreate(draft)}
                            isPending={isPending}
                            tooltip={tooltipWithHotkey(submitLabel, ['mod', 'enter'])}
                            onPress={submit}
                        >
                            {submitLabel}
                        </Button>
                    </>
                }
            >
                {error && (
                    <Text color="danger" role="alert">
                        {error}
                    </Text>
                )}
            </TaskComposer>
        </div>
    );
}
