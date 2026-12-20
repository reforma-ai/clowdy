import { use } from 'react';

import { TaskChipButton } from '../../shared/TaskChip';
import { StreamLinksContext } from '../StreamLinks';
import { useSelectionPress } from './selectionPress';

import type { Task } from '@clowdy/protocol';

/** A task named in a message, opening it through the stream's links. */
export function TaskKeyChip({ task, className }: { task: Pick<Task, 'id' | 'key' | 'title'>; className?: string }) {
    const { onOpenTask } = use(StreamLinksContext);
    const { onPressStart, isSelectionPress } = useSelectionPress();

    return (
        <TaskChipButton
            task={task}
            className={className}
            onPressStart={onPressStart}
            onPress={event => !isSelectionPress(event) && onOpenTask?.(task.id)}
        />
    );
}
