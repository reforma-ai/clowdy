import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Close, EditPen, Layers } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { PickerPopover } from '../../shared/PickerPopover';
import { PropertyPill } from './PropertyPill';
import { NO_PARENT, parentOptions } from './pickerOptions';
import { StatusIcon } from './status';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';

export interface ParentPropertyProps {
    /** The task, or a draft of one: only where it sits counts. */
    task: Pick<Task, 'parentId'>;
    /** The task this one is inside, when it is known. */
    parent: Task | undefined;
    statuses: readonly TaskStatus[];
    /** Opens a task in the panel. A draft has nowhere to go and leaves it out: its parent pill opens the picker. */
    onOpen?: (taskId: TaskId) => void;
    /** The tasks it may be moved under (`parentCandidates`), its present parent among them. Needed with `onChange`. */
    candidates?: readonly Task[];
    /** Moves the task under the task, or out of its parent with `null`. Not called for the parent it has already. Without it the parent only opens. */
    onChange?: (parentId: TaskId | null) => void;
    /** What the pill says for a parent that is set but not known: it is not on the board, it is being read. */
    unknownText?: string;
    /** Render without a pill border (used when placed directly above the task title). */
    isBorderless?: boolean;
}

/**
 * Where the task sits, as a pill. A root says "Parent" in the muted tone and opens the picker; a task with a parent shows its status, key and title, and opens a menu: open the parent,
 * change it in the picker, or take the task out of it. The picker lists "No parent" first and then the tasks the task may go under, so the person never offers the daemon a loop or a
 * level past the limit; what the daemon still refuses it says in a toast. Without `onChange` the pill only opens the parent.
 */
export function ParentProperty({
    task,
    parent,
    statuses,
    onOpen,
    candidates = [],
    onChange,
    unknownText = 'Parent is not on the board',
    isBorderless = false,
}: ParentPropertyProps) {
    const trigger = useRef<HTMLButtonElement>(null);
    const [anchor, setAnchor] = useState<Element | null>(null);
    const status = parent && statuses.find(candidate => candidate.id === parent.statusId);
    const hasParent = task.parentId !== undefined;

    const pick = (id: string) => {
        const next = id === NO_PARENT ? null : id;

        if (next !== (task.parentId ?? null)) onChange?.(next);
    };

    const text = parent ? `${parent.key} ${parent.title}` : hasParent ? unknownText : m.desktop_workspace_parent();
    const icon = status ? <StatusIcon category={status.category} /> : <Layers />;
    const openPicker = () => setAnchor(trigger.current);

    const picker = anchor && (
        <PickerPopover
            anchor={anchor}
            options={parentOptions(candidates, statuses)}
            selectedIds={[task.parentId ?? NO_PARENT]}
            aria-label={m.desktop_workspace_parent()}
            placeholder={m.desktop_workspace_find_a_task()}
            onPick={pick}
            onClose={() => setAnchor(null)}
        />
    );

    // A root, or a parent that is set but not known: the picker is all there is to open.
    if (!parent) {
        return (
            <>
                <PropertyPill
                    ref={trigger}
                    name={m.desktop_workspace_parent()}
                    text={text}
                    spoken={hasParent ? text : m.desktop_workspace_none()}
                    icon={icon}
                    isEmpty
                    isDisabled={candidates.length === 0}
                    disabledReason={hasParent ? undefined : m.desktop_workspace_no_task_to_put_it_under()}
                    isStatic={!onChange}
                    isBorderless={isBorderless}
                    onPress={openPicker}
                />
                {picker}
            </>
        );
    }

    // Only read: the parent opens on a press.
    if (!onChange)
        return (
            <PropertyPill
                name={m.desktop_workspace_parent()}
                text={text}
                icon={icon}
                isBorderless={isBorderless}
                onPress={() => onOpen?.(parent.id)}
            />
        );

    // A draft: changing the parent is all a press can do.
    if (!onOpen)
        return (
            <>
                <PropertyPill
                    ref={trigger}
                    name={m.desktop_workspace_parent()}
                    text={text}
                    icon={icon}
                    isBorderless={isBorderless}
                    onPress={openPicker}
                />
                {picker}
            </>
        );

    return (
        <>
            <MenuTrigger>
                <PropertyPill
                    ref={trigger}
                    name={m.desktop_workspace_parent()}
                    text={text}
                    icon={icon}
                    isBorderless={isBorderless}
                />
                <Popover placement="bottom start" spacing="xs">
                    <Menu aria-label={m.desktop_workspace_parent()} size="sm">
                        <MenuItem
                            id="open"
                            text={m.desktop_open_named({ name: parent.key })}
                            icon={<Layers />}
                            onAction={() => onOpen(parent.id)}
                        />
                        <MenuItem
                            id="change"
                            text={m.desktop_task_change_parent()}
                            icon={<EditPen />}
                            onAction={openPicker}
                        />
                        <MenuItem
                            id="remove"
                            text={m.desktop_task_remove_parent()}
                            icon={<Close />}
                            onAction={() => onChange(null)}
                        />
                    </Menu>
                </Popover>
            </MenuTrigger>
            {picker}
        </>
    );
}
