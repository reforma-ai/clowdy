import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { User } from '@clowdy/icons/14';
import { assigneeKey, changedAssignees, MAX_TASK_ASSIGNEES } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useMemo } from 'react';

import { PickerList, type PickerOption } from '../../shared/PickerPopover';
import { AssigneeMark } from './AssigneeMarks';
import styles from './LabelPicker.module.css';
import { assignableTo, assigneeName, byKind, goneAssignees, UNASSIGNED_ID } from './taskAssignees';

import type { TaskAssignee } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export interface AssigneePickerProps {
    /** The element the picker opens beside. */
    anchor: Element;
    /** Who the task is assigned to now, in order. */
    assignees: readonly TaskAssignee[];
    source?: BackendTaskSource;
    /** Puts the assignees as this whole list. */
    onChange: (assignees: TaskAssignee[]) => void;
    onClose: () => void;
}

/**
 * People and AI roles in one list that stays open, so several can be toggled; **Unassigned** takes everybody off. Who is on the task and cannot be added any more
 * is listed with a note and, taken off, leaves the list.
 */
export const AssigneePicker = observer(function AssigneePicker({
    anchor,
    assignees,
    source,
    onChange,
    onClose,
}: AssigneePickerProps) {
    const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
    const gone = goneAssignees([{ assignees: [...assignees] }], source);
    const all = byKind([...assignableTo(source), ...gone]);
    const selected = assignees.map(assigneeKey);
    const isFull = assignees.length >= MAX_TASK_ASSIGNEES;
    const hasRoles = all.some(({ kind }) => kind === 'role');

    const options: PickerOption[] = [
        { id: UNASSIGNED_ID, label: m.desktop_workspace_unassigned_text(), icon: <User /> },
        ...all.map(item => ({
            id: assigneeKey(item),
            label: assigneeName(item, source),
            icon: <AssigneeMark assignee={item} source={source} />,
            description: gone.includes(item) ? m.desktop_task_assignee_gone() : undefined,
            isDisabled: isFull && !selected.includes(assigneeKey(item)),
            // A Space with people only needs no headings.
            ...(hasRoles && {
                group: item.kind,
                groupLabel: item.kind === 'user' ? m.desktop_task_assignee_people : m.org_roles_title,
            }),
        })),
    ];

    const pick = (id: string) => {
        if (id === UNASSIGNED_ID) return assignees.length > 0 ? onChange([]) : undefined;

        const item = all.find(candidate => assigneeKey(candidate) === id);

        if (item)
            onChange(
                changedAssignees<TaskAssignee>(assignees, selected.includes(id) ? { remove: [item] } : { add: [item] })
            );
    };

    return (
        <Popover
            triggerRef={anchorRef}
            isOpen
            onOpenChange={isOpen => {
                if (!isOpen) onClose();
            }}
            placement="bottom start"
            className={styles.popover}
            data-picker-popover=""
        >
            <PickerList
                options={options}
                toggles
                selectedIds={selected.length > 0 ? selected : [UNASSIGNED_ID]}
                aria-label={m.desktop_workspace_assignee()}
                placeholder={m.desktop_workspace_find_a_member()}
                onPick={pick}
            />
        </Popover>
    );
});
