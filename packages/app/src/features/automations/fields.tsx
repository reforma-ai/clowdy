import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { Switch } from '@clowdy/components/Switch';

import styles from './Automations.module.css';
import { issueText } from './text';

import type { ReactNode } from 'react';
import type { AutomationDraft } from './draft';

/** A page shows one document, so the path of a field is its ID on the page too. */
export const fieldId = (path: string): string => `automation-field:${path}`;

/** A field of the document with its name, its hint and what is wrong with it. `path` is where it is in the document. */
export function Field({
    draft,
    path,
    label,
    hint,
    error,
    children,
}: {
    draft: AutomationDraft;
    path: string;
    label: string;
    hint?: ReactNode;
    /** What is wrong, when it is not one problem at the path itself. */
    error?: string;
    children: ReactNode;
}) {
    const problem = draft.problemAt(path);
    const wrong = error ?? (problem && issueText(problem));
    return (
        <FormField
            id={fieldId(path)}
            size="sm"
            layout="vertical"
            className={styles.field}
            isInvalid={wrong !== undefined}
            descriptionPlacement="bottom"
        >
            <FormField.Label>{label}</FormField.Label>
            {children}
            {/* One line under the field at a time: what is wrong is more urgent than the hint. */}
            {hint && !wrong && <FormField.Description>{hint}</FormField.Description>}
            <FormField.Error>{wrong}</FormField.Error>
        </FormField>
    );
}

export interface Choice {
    id: string;
    label: string;
    description?: string;
    isDisabled?: boolean;
}

export function ChoiceField({
    draft,
    path,
    label,
    hint,
    placeholder,
    choices,
    value,
    isDisabled,
    showSearch,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    label: string;
    hint?: ReactNode;
    placeholder?: string;
    choices: readonly Choice[];
    value: string | undefined;
    isDisabled: boolean;
    showSearch?: boolean;
    onChange: (id: string) => void;
}) {
    // A value that is not among the choices any more is still what the document says.
    const all =
        value === undefined || choices.some(({ id }) => id === value)
            ? choices
            : [...choices, { id: value, label: value } satisfies Choice];
    return (
        <Field draft={draft} path={path} label={label} hint={hint}>
            <Select
                size="md"
                aria-label={label}
                className={styles.select}
                placeholder={placeholder}
                isDisabled={isDisabled}
                showSearch={showSearch}
                isVirtualized={showSearch}
                valueDisplay="text"
                items={all}
                selectedKey={value ?? null}
                onSelectionChange={(id: string | null) => {
                    if (id !== null && id !== value) onChange(id);
                }}
            >
                {choice => (
                    <ListBoxItem
                        id={choice.id}
                        text={choice.label}
                        textValue={choice.label}
                        description={choice.description}
                        stacked={choice.description !== undefined}
                        isDisabled={choice.isDisabled}
                    >
                        {choice.label}
                    </ListBoxItem>
                )}
            </Select>
        </Field>
    );
}

/** A whole number with its unit after it. Empty gives `undefined`, which leaves the usual value. */
export function NumberField({
    draft,
    path,
    label,
    hint,
    value,
    placeholder,
    max,
    isDisabled,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    label: string;
    hint?: ReactNode;
    value: number | undefined;
    placeholder?: string;
    max: number;
    isDisabled: boolean;
    onChange: (value: number | undefined) => void;
}) {
    return (
        <Field draft={draft} path={path} label={label} hint={hint}>
            <Input
                type="number"
                aria-label={label}
                minValue={1}
                maxValue={max}
                placeholder={placeholder}
                value={value ?? Number.NaN}
                isDisabled={isDisabled}
                onChange={next => onChange(Number.isNaN(next) ? undefined : Math.round(next))}
            />
        </Field>
    );
}

/** A rule that is on or off, with what it means. */
export function SwitchField({
    label,
    hint,
    isSelected,
    isDisabled,
    onChange,
}: {
    label: string;
    hint?: string;
    isSelected: boolean;
    isDisabled: boolean;
    onChange: (isSelected: boolean) => void;
}) {
    return (
        <FormField size="sm" className={styles.switchField}>
            <FormField.Label>{label}</FormField.Label>
            {hint && <FormField.Description>{hint}</FormField.Description>}
            <Switch size="sm" aria-label={label} isSelected={isSelected} isDisabled={isDisabled} onChange={onChange} />
        </FormField>
    );
}
