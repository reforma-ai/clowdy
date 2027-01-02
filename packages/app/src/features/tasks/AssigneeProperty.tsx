import { Chip } from '@clowdy/components/Chip';
import * as m from '@clowdy/i18n/messages';
import { User } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import { useProjectState } from '../../stores';
import { AssigneeMarks } from './AssigneeMarks';
import { AssigneePicker } from './AssigneePicker';
import { PropertyPill } from './PropertyPill';
import { assignableTo, assigneeName } from './taskAssignees';

import type { Task, TaskAssignee } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export interface AssigneePropertyProps {
    task: Pick<Task, 'assignees'>;
    source?: BackendTaskSource;
    /** Puts the assignees as this whole list. Without it the pill only shows who the task is assigned to. */
    onChange?: (assignees: TaskAssignee[]) => void;
}

/** Who the task is assigned to, people and AI roles, as a pill that opens the picker; the same control for local and backend Spaces. Nobody says the property's name in the muted tone. */
export const AssigneeProperty = observer(function AssigneeProperty({ task, source, onChange }: AssigneePropertyProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const assignees = task.assignees ?? [];
    const isEmpty = assignees.length === 0;
    const names = assignees.map(item => assigneeName(item, source)).join(', ');
    const reason = source?.unavailable ?? source?.whyNot('assignee');

    return (
        <>
            <PropertyPill
                ref={trigger}
                name={m.desktop_workspace_assignee()}
                text={isEmpty ? m.desktop_workspace_assignee() : names}
                icon={isEmpty ? <User /> : <AssigneeMarks assignees={assignees} source={source} />}
                hasWideIcon={assignees.length > 1}
                spoken={isEmpty ? m.desktop_workspace_unassigned_text() : names}
                isEmpty={isEmpty}
                isDisabled={reason !== undefined || (isEmpty && assignableTo(source).length === 0)}
                disabledReason={reason}
                isStatic={!onChange}
                onPress={() => setAnchor(trigger.current)}
            />

            {anchor && onChange && (
                <AssigneePicker
                    anchor={anchor}
                    assignees={assignees}
                    source={source}
                    onChange={next => {
                        if (reason === undefined) onChange(next);
                    }}
                    onClose={() => setAnchor(null)}
                />
            )}
        </>
    );
});

/** One compact label for work ownership, distinct from the agents running a task: the name of one assignee, or the marks of several. */
export const TaskAssigneeChip = observer(function TaskAssigneeChip({ task }: { task: Pick<Task, 'assignees'> }) {
    const { source } = useProjectState();
    const assignees = task.assignees ?? [];
    if (assignees.length === 0) return null;
    const names = assignees.map(item => assigneeName(item, source)).join(', ');
    return (
        <Chip
            icon={<AssigneeMarks assignees={assignees} source={source} />}
            role="img"
            aria-label={
                assignees.length === 1
                    ? m.desktop_assignee_named({ name: names })
                    : m.desktop_assignees_named({ names })
            }
            title={names}
        >
            {assignees.length === 1 ? names : undefined}
        </Chip>
    );
});
