import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { User } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { useProjectState } from '../../stores';
import { Section } from './DetailSections';
import styles from './ParentRow.module.css';
import { assigneeName, assigneeOptions, UNASSIGNED_ID } from './taskAssignees';

import type { Task } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export interface AssigneeSectionProps {
    task: Pick<Task, 'assigneeUserId'>;
    source?: BackendTaskSource;
    onChange?: (userId: string | null) => Promise<boolean>;
}

/** The same human assignment control for local and backend Spaces. */
export function AssigneeSection({ task, source, onChange }: AssigneeSectionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const [pending, setPending] = useState(false);
    const assigneeUserId = task.assigneeUserId ?? null;
    const options = assigneeOptions(source);
    const reason = source?.unavailable ?? source?.whyNot('assignee');

    const pick = async (id: string) => {
        const next = id === UNASSIGNED_ID ? null : id;

        if (next === assigneeUserId || pending || !onChange) return;

        setPending(true);
        try {
            await onChange(next);
        } finally {
            setPending(false);
        }
    };

    return (
        <Section title="Assignee">
            <div className={styles.row}>
                <span className={styles.none}>{assigneeName(assigneeUserId, source)}</span>
                {onChange && (
                    <Button
                        ref={trigger}
                        size="xs"
                        variant="bordered"
                        isDisabled={reason !== undefined || (options.length === 1 && assigneeUserId === null)}
                        isPending={pending}
                        disabledReason={reason}
                        aria-label="Change assignee"
                        onPress={() => setAnchor(trigger.current)}
                    >
                        Change
                    </Button>
                )}
            </div>

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={options}
                    selectedIds={[assigneeUserId ?? UNASSIGNED_ID]}
                    aria-label="Assignee"
                    placeholder="Find a person…"
                    onPick={id => void pick(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </Section>
    );
}

/** One compact label for human work ownership, distinct from the agents running a task. */
export function TaskAssigneeChip({ task }: { task: Pick<Task, 'assigneeUserId'> }) {
    const { source } = useProjectState();
    if (!task.assigneeUserId) return null;
    const name = assigneeName(task.assigneeUserId, source);
    return (
        <Chip icon={<User width={12} height={12} />} role="img" aria-label={`Assignee ${name}`} title={name}>
            {name}
        </Chip>
    );
}
