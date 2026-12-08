import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { Section } from './DetailSections';
import styles from './ParentRow.module.css';

import type { Task } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

const NOBODY = '__nobody';

export interface AssigneeSectionProps {
    task: Pick<Task, 'id'>;
    /** The assignee the backend has on the task, or none. */
    assigneeUserId: string | null;
    source: BackendTaskSource;
}

/** Who the task of a backend Space is assigned to: a member of the Space's team, picked from the people the backend lists. */
export function AssigneeSection({ task, assigneeUserId, source }: AssigneeSectionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const assignee = source.assignees.find(user => user.id === assigneeUserId);
    const reason = source.unavailable;

    const pick = async (id: string) => {
        const next = id === NOBODY ? null : id;

        if (next === assigneeUserId) return;

        const result = await source.assign(task.id, next);

        if (!result.ok) toast.error({ message: result.error.message });
    };

    return (
        <Section title="Assignee">
            <div className={styles.row}>
                <span className={styles.none}>{assignee?.name ?? (assigneeUserId ? 'Someone else' : 'Nobody')}</span>
                <Button
                    ref={trigger}
                    size="xs"
                    variant="bordered"
                    isDisabled={reason !== undefined || source.assignees.length === 0}
                    disabledReason={reason}
                    aria-label="Change assignee"
                    onPress={() => setAnchor(trigger.current)}
                >
                    Change
                </Button>
            </div>

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={[
                        { id: NOBODY, label: 'Nobody' },
                        ...source.assignees.map(user => ({ id: user.id, label: user.name })),
                    ]}
                    selectedIds={[assigneeUserId ?? NOBODY]}
                    aria-label="Assignee"
                    placeholder="Find a person…"
                    onPick={id => void pick(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </Section>
    );
}
