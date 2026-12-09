import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Robot2, User } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { useProjectState } from '../../stores';
import { Section } from './DetailSections';
import styles from './ParentRow.module.css';
import { assigneeMembers, assigneeName, assigneeOptions, UNASSIGNED_ID } from './taskAssignees';

import type { ProjectSettings, Task } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export interface AssigneeSectionProps {
    task: Pick<Task, 'assigneeUserId'>;
    source?: BackendTaskSource;
    settings?: ProjectSettings;
    onChange?: (userId: string | null) => Promise<boolean>;
}

/** The same member assignment control for local and backend Spaces. */
export const AssigneeSection = observer(function AssigneeSection({
    task,
    source,
    settings,
    onChange,
}: AssigneeSectionProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const [pending, setPending] = useState(false);
    const assigneeUserId = task.assigneeUserId ?? null;
    const options = assigneeOptions(source, settings).map(option => ({
        ...option,
        icon: option.kind === 'ai' ? <Robot2 /> : undefined,
    }));
    const reason = source?.unavailable ?? source?.whyNot('assignee');

    const pick = async (id: string) => {
        const next = id === UNASSIGNED_ID ? null : id;

        if (next === assigneeUserId || pending || !onChange || source?.unavailable || source?.whyNot('assignee'))
            return;
        if (next !== null && !assigneeOptions(source, settings).some(option => option.id === next)) return;

        setPending(true);
        try {
            await onChange(next);
        } finally {
            setPending(false);
        }
    };

    return (
        <Section title="Assignee">
            {onChange ? (
                <Button
                    ref={trigger}
                    size="sm"
                    variant="transparent"
                    className={styles.value}
                    isDisabled={reason !== undefined || (options.length === 1 && assigneeUserId === null)}
                    isPending={pending}
                    disabledReason={reason}
                    aria-label={`Change assignee, ${assigneeName(assigneeUserId, source, settings)}`}
                    onPress={() => setAnchor(trigger.current)}
                >
                    <span className={assigneeUserId === null ? styles.none : undefined}>
                        {assigneeName(assigneeUserId, source, settings)}
                    </span>
                </Button>
            ) : (
                <span className={styles.none}>{assigneeName(assigneeUserId, source, settings)}</span>
            )}

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={options}
                    selectedIds={[assigneeUserId ?? UNASSIGNED_ID]}
                    aria-label="Assignee"
                    placeholder="Find a member…"
                    onPick={id => void pick(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </Section>
    );
});

/** One compact label for work ownership, distinct from the agents running a task. */
export const TaskAssigneeChip = observer(function TaskAssigneeChip({ task }: { task: Pick<Task, 'assigneeUserId'> }) {
    const { source, project } = useProjectState();
    if (!task.assigneeUserId) return null;
    const name = assigneeName(task.assigneeUserId, source, project.settings);
    const Icon =
        assigneeMembers(source, project.settings).find(member => member.id === task.assigneeUserId)?.kind === 'ai'
            ? Robot2
            : User;
    return (
        <Chip icon={<Icon width={12} height={12} />} role="img" aria-label={`Assignee ${name}`} title={name}>
            {name}
        </Chip>
    );
});
