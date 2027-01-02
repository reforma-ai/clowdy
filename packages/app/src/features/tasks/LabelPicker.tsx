import { RowActionButton, RowControls } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Edit, Plus } from '@clowdy/icons/14';
import { useMemo, useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { PickerList, type PickerOption } from '../../shared/PickerPopover';
import { useProjectState, useRootStore } from '../../stores';
import { LabelDot } from './LabelChips';
import { LabelForm } from './LabelForm';
import styles from './LabelPicker.module.css';
import { CREATE_LABEL, countCarrying, createdLabelId, labelNamed, toggledLabelIds } from './taskLabels';

import type { TaskLabel, TaskLabelId } from '@clowdy/protocol';

export interface LabelPickerProps {
    /** The element the picker opens beside. */
    anchor: Element;
    /** The labels the task carries now, in the order they were put on. */
    labelIds: readonly TaskLabelId[];
    /** Puts the task's labels as this whole list. */
    onChange: (labelIds: TaskLabelId[]) => void;
    onClose: () => void;
    /** The person may make, change and delete labels. Off for a Space of a backend, which makes labels by name when a task carries one it lacks. On when absent. */
    canAdminister?: boolean;
}

/**
 * The rows of the picker: each label of the project with its color, a button that opens its form, and (in `selectedIds`) a check when the task carries it; then, when the words typed
 * are no label's name (ignoring case), a row that makes a label of them. The row of a new label comes last, so Enter on words that match labels toggles the first of those.
 */
function labelOptions(
    labels: readonly TaskLabel[],
    typed: string,
    onEdit: ((labelId: TaskLabelId) => void) | undefined
): PickerOption[] {
    const options: PickerOption[] = labels.map(label => ({
        id: label.id,
        label: label.name,
        icon: <LabelDot color={label.color} />,
        action: onEdit && (
            <RowControls>
                <RowActionButton
                    icon={<Edit />}
                    label={m.desktop_edit_label_named({ name: label.name })}
                    onPress={() => onEdit(label.id)}
                />
            </RowControls>
        ),
    }));

    if (onEdit && typed !== '' && !labelNamed(labels, typed))
        options.push({
            id: CREATE_LABEL,
            label: m.desktop_create_label_named({ name: typed }),
            icon: <Plus aria-hidden />,
        });

    return options;
}

/**
 * The picker of a task's labels: a list of the project's labels with a search field, which stays open so several can be toggled. A press on a label puts it on the task or takes it off;
 * words that are no label's name offer **Create label**, which makes the label and then puts it on the task, and says the daemon's refusal in the picker (a name too long, say). The
 * button at the end of a row opens that label's form in the same popover (`LabelForm`). The labels are put on by the owner's `onChange`, which sends the whole new list.
 */
export function LabelPicker({ anchor, labelIds, onChange, onClose, canAdminister = true }: LabelPickerProps) {
    const root = useRootStore();
    const project = useProjectState();
    const [query, setQuery] = useState('');
    const [editing, setEditing] = useState<TaskLabelId | null>(null);
    const [error, setError] = useState<string>();
    const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
    const typed = query.trim();
    const options = labelOptions(project.labels, typed, canAdminister ? setEditing : undefined);
    // A label that went away while its form was open leaves the list on show.
    const label = editing === null ? undefined : project.labelById.get(editing);

    const create = async (name: string) => {
        const result = await root.commandForProject(project, {
            type: 'task.label.create',
            projectId: project.id,
            name,
        });

        if (!result.ok) return setError(displayError(result.error));

        const id = createdLabelId(result.data);

        if (id) onChange([...labelIds, id]);
    };

    const pick = (id: string) => {
        setError(undefined);

        if (id === CREATE_LABEL) void create(typed);
        else onChange(toggledLabelIds(labelIds, id));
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
            {label ? (
                <LabelForm
                    label={label}
                    carriers={
                        countCarrying(project.tasks.values(), label.id) +
                        countCarrying(project.archivedKnown.values(), label.id)
                    }
                    onBack={() => setEditing(null)}
                    onAskDelete={onClose}
                />
            ) : (
                <>
                    <PickerList
                        options={options}
                        selectedIds={labelIds}
                        toggles
                        empty={canAdminister ? m.desktop_label_type_create() : m.desktop_labels_not_found()}
                        aria-label={m.desktop_workspace_labels()}
                        placeholder={canAdminister ? m.desktop_label_find_create() : m.desktop_label_find()}
                        onQueryChange={value => {
                            setQuery(value);
                            setError(undefined);
                        }}
                        onPick={pick}
                    />
                    {error && (
                        <p role="alert" className={styles.error}>
                            {error}
                        </p>
                    )}
                </>
            )}
        </Popover>
    );
}
