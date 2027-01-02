import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronLeft } from '@clowdy/icons/14';
import { isBlockedLabel, MAX_TASK_LABEL_NAME } from '@clowdy/protocol';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useProjectState, useRootStore } from '../../stores';
import styles from './LabelForm.module.css';
import { colorName, swatchesFor } from './taskLabels';

import type { TaskLabel } from '@clowdy/protocol';

export interface LabelFormProps {
    label: TaskLabel;
    isCreating?: boolean;
    /** How many tasks carry the label, which deleting it takes it off. */
    carriers: number;
    /** Back to the list of labels, after a save or a delete, or by the button. */
    onBack: () => void;
    /** Called before the question about a delete opens: a popover that holds the form goes away first. */
    onAskDelete?: () => void;
}

/**
 * The form of one label, in the picker's popover: its name (`Blocked` cannot be renamed, so its field is off and says so), the colors to choose from with the current one marked
 * (`Blocked` can be recolored), **Save**, and **Delete**, which asks in a dialog and says how many tasks lose the label (`Blocked` cannot be deleted). A refusal of the daemon is said
 * in the form, or in that dialog, and nothing closes.
 */
export function LabelForm({ label, carriers, onBack, isCreating = false, onAskDelete }: LabelFormProps) {
    const root = useRootStore();
    const project = useProjectState();
    const isBuiltIn = isBlockedLabel(label);
    const [name, setName] = useState(label.name);
    const [color, setColor] = useState(label.color);
    const [error, setError] = useState<string>();
    const [isSaving, setIsSaving] = useState(false);
    const trimmed = name.trim();
    const changed = (!isBuiltIn && trimmed !== label.name) || color !== label.color;

    const save = async () => {
        if ((!changed && !isCreating) || trimmed === '' || isSaving) return;

        setIsSaving(true);
        setError(undefined);

        const result = await root.commandForProject(
            project,
            isCreating
                ? { type: 'task.label.create', projectId: project.id, name: trimmed, color }
                : {
                      type: 'task.label.update',
                      labelId: label.id,
                      ...(!isBuiltIn && trimmed !== label.name && { name: trimmed }),
                      ...(color !== label.color && { color }),
                  }
        );

        setIsSaving(false);

        if (result.ok) onBack();
        else setError(displayError(result.error));
    };

    const remove = async () => {
        const result = await root.commandForProject(project, { type: 'task.label.delete', labelId: label.id });

        if (!result.ok) throw new Error(displayError(result.error));
        onBack();
    };

    return (
        <form
            className={styles.form}
            aria-label={m.desktop_label_named({ name: label.name })}
            onSubmit={event => {
                event.preventDefault();
                void save();
            }}
        >
            <div className={styles.header}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_workspace_back_to_the_labels()}
                    onPress={onBack}
                >
                    <ChevronLeft aria-hidden="true" />
                </Button>
                <Text className={styles.title}>
                    {isCreating ? m.desktop_workspace_create_label() : m.desktop_label_edit()}
                </Text>
            </div>

            <div className={styles.content}>
                <FormField layout="vertical" size="sm">
                    <FormField.Label>{m.desktop_workspace_name()}</FormField.Label>
                    <Input
                        type="text"
                        size="sm"
                        variant="bordered"
                        aria-label={m.desktop_workspace_name()}
                        value={name}
                        onChange={setName}
                        isDisabled={isBuiltIn}
                        autoFocus={!isBuiltIn}
                        maxLength={MAX_TASK_LABEL_NAME}
                        spellCheck={false}
                    />
                    {isBuiltIn && (
                        <FormField.Description>
                            {m.desktop_workspace_the_blocked_label_cannot_be_renamed()}
                        </FormField.Description>
                    )}
                </FormField>

                <div className={styles.field}>
                    <Text variant="sm" id={`label-color-${label.id}`}>
                        {m.desktop_settings_copy_color()}
                    </Text>
                    <div className={styles.swatches} role="radiogroup" aria-labelledby={`label-color-${label.id}`}>
                        {swatchesFor(label.color).map(swatch => (
                            // The color is the swatch's data, so it is the one inline style.
                            <button
                                key={swatch}
                                type="button"
                                role="radio"
                                className={styles.swatch}
                                style={{ backgroundColor: swatch }}
                                aria-checked={swatch === color}
                                aria-label={colorName(swatch)}
                                title={colorName(swatch)}
                                onClick={() => setColor(swatch)}
                            />
                        ))}
                    </div>
                </div>

                {error && (
                    <p role="alert" className={styles.error}>
                        {error}
                    </p>
                )}

                <div className={styles.actions}>
                    {!isCreating && (
                        <Button
                            variant="filling"
                            color="danger"
                            size="sm"
                            isDisabled={isBuiltIn || isSaving}
                            disabledReason={m.desktop_protected_blocked_label()}
                            onPress={() => {
                                onAskDelete?.();
                                openConfirmModal({
                                    title: m.desktop_label_delete_title({ name: label.name }),
                                    message: m.desktop_label_delete_message({ count: carriers }),
                                    initialFocus: 'cancel',
                                    errorIn: 'dialog',
                                    confirmLabel: m.common_delete(),
                                    destructive: true,
                                    onConfirm: remove,
                                });
                            }}
                        >
                            {m.common_delete()}
                        </Button>
                    )}
                    <Button
                        type="submit"
                        color="primary"
                        size="sm"
                        isDisabled={(!changed && !isCreating) || trimmed === ''}
                        isPending={isSaving}
                    >
                        {isCreating ? m.desktop_workspace_create_label() : m.common_save()}
                    </Button>
                </div>
            </div>
        </form>
    );
}
