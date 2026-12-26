import { Chip } from '@clowdy/components/Chip';
import * as m from '@clowdy/i18n/messages';
import { User } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { useProjectState } from '../../stores';
import { PropertyPill } from './PropertyPill';
import { assigneeName, assigneeOptions, UNASSIGNED_ID } from './taskAssignees';

import type { Task } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export interface AssigneePropertyProps {
    task: Pick<Task, 'assigneeUserId'>;
    source?: BackendTaskSource;
    /** Without it the pill only shows who the task is assigned to. */
    onChange?: (userId: string | null) => Promise<boolean>;
}

/** Who the task is assigned to, as a pill that opens the member picker; the same control for local and backend Spaces. Unassigned says m.desktop_workspace_assignee() in the muted tone. */
export const AssigneeProperty = observer(function AssigneeProperty({ task, source, onChange }: AssigneePropertyProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const [pending, setPending] = useState(false);
    const assigneeUserId = task.assigneeUserId ?? null;
    const options = assigneeOptions(source);
    const reason = source?.unavailable ?? source?.whyNot('assignee');

    const pick = async (id: string) => {
        const next = id === UNASSIGNED_ID ? null : id;

        if (next === assigneeUserId || pending || !onChange || source?.unavailable || source?.whyNot('assignee'))
            return;
        if (next !== null && !options.some(option => option.id === next)) return;

        setPending(true);
        try {
            await onChange(next);
        } finally {
            setPending(false);
        }
    };

    return (
        <>
            <PropertyPill
                ref={trigger}
                name={m.desktop_workspace_assignee()}
                text={assigneeUserId === null ? m.desktop_workspace_assignee() : assigneeName(assigneeUserId, source)}
                icon={<User />}
                spoken={assigneeName(assigneeUserId, source)}
                isEmpty={assigneeUserId === null}
                isDisabled={reason !== undefined || (options.length === 1 && assigneeUserId === null)}
                disabledReason={reason}
                isPending={pending}
                isStatic={!onChange}
                onPress={() => setAnchor(trigger.current)}
            />

            {anchor && (
                <PickerPopover
                    anchor={anchor}
                    options={options}
                    selectedIds={[assigneeUserId ?? UNASSIGNED_ID]}
                    aria-label={m.desktop_workspace_assignee()}
                    placeholder={m.desktop_workspace_find_a_member()}
                    onPick={id => void pick(id)}
                    onClose={() => setAnchor(null)}
                />
            )}
        </>
    );
});

/** One compact label for work ownership, distinct from the agents running a task. */
export const TaskAssigneeChip = observer(function TaskAssigneeChip({ task }: { task: Pick<Task, 'assigneeUserId'> }) {
    const { source } = useProjectState();
    if (!task.assigneeUserId) return null;
    const name = assigneeName(task.assigneeUserId, source);
    return (
        <Chip
            icon={<User width={12} height={12} />}
            role="img"
            aria-label={m.desktop_assignee_named({ name })}
            title={name}
        >
            {name}
        </Chip>
    );
});
