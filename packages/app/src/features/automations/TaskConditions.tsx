import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { TagGroup } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { CircleWarning, Plus } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useRef } from 'react';

import { PickerList } from '../../shared/PickerPopover';
import styles from './Automations.module.css';
import { useAutomations } from './context';
import { Field } from './fields';
import { patched } from './flowEdit';
import { type ConditionName, type ConditionOption, optionOf, priorityChoices, valueOf } from './taskChoices';
import { CONDITIONS, issueText } from './text';

import type { AutomationTaskTrigger } from '@clowdy/protocol';
import type { AutomationDraft } from './draft';

const FIND: Record<ConditionName, () => string> = {
    status: m.automation_condition_find,
    labels: m.desktop_label_find,
    priority: m.automation_condition_find,
    assignees: m.desktop_workspace_find_a_member,
};

/** What a task has to be for the automation to start: any value of a field, and every field that has one. */
export const TaskConditions = observer(function TaskConditions({
    draft,
    path,
    trigger,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    trigger: AutomationTaskTrigger;
    isReadOnly: boolean;
    onChange: (trigger: AutomationTaskTrigger) => void;
}) {
    const problem = draft.problemAt(`${path}.when`);
    return (
        <div className={styles.fields}>
            <Text variant="sm" color="secondary">
                {m.automation_task_fits_already()}
            </Text>
            {CONDITIONS.map(({ id, label }) => (
                <ConditionField
                    key={id}
                    draft={draft}
                    path={`${path}.when.${id}`}
                    name={id}
                    label={label()}
                    values={trigger.when[id] ?? []}
                    isReadOnly={isReadOnly}
                    onChange={values =>
                        onChange({
                            ...trigger,
                            when: patched(trigger.when, { [id]: values.length > 0 ? values : undefined }),
                        })
                    }
                />
            ))}
            {problem && (
                <Text role="alert" variant="sm" color="danger">
                    {issueText(problem)}
                </Text>
            )}
        </div>
    );
});

const ConditionField = observer(function ConditionField({
    draft,
    path,
    name,
    label,
    values,
    isReadOnly,
    onChange,
}: {
    draft: AutomationDraft;
    path: string;
    name: ConditionName;
    label: string;
    values: readonly string[];
    isReadOnly: boolean;
    onChange: (values: string[]) => void;
}) {
    const { store } = useAutomations();
    const { value: choices, failure } = store.taskChoices;
    const add = useRef<HTMLButtonElement>(null);
    // The priorities are the same everywhere, so they wait for nothing.
    const options: readonly ConditionOption[] | undefined =
        name === 'priority' ? priorityChoices() : choices?.options[name];
    const problems = draft.problemsUnder(path);
    const shown = values.map((value, index) => {
        const option = options && optionOf(options, value);
        const isGone = options
            ? !option
            : problems.some(({ path: at, code }) => at === `${path}[${index}]` && code.startsWith('unknown_'));
        return { value, option, isGone, label: option?.label ?? value };
    });
    const gone = shown.filter(({ isGone }) => isGone).map(item => item.label);
    const other = problems.find(({ code }) => !code.startsWith('unknown_'));
    const error =
        gone.length > 0 ? m.automation_conditions_gone({ names: gone.join(', ') }) : other && issueText(other);

    const toggle = (id: string) => {
        const option = options?.find(each => each.id === id);
        if (!options || !option) return;
        const rest = shown.filter(item => item.option?.id !== id).map(({ value }) => value);
        onChange(rest.length < values.length ? rest : [...values, valueOf(options, option)]);
    };
    const remove = (value: string) => {
        onChange(values.filter(each => each !== value));
        // The list of the values goes with the last of them, and the focus with it.
        if (values.length === 1) add.current?.focus();
    };

    return (
        <Field draft={draft} path={path} label={label} error={error}>
            <div className={styles.conditions} data-condition={name}>
                {shown.length > 0 && (
                    <TagGroup
                        aria-label={label}
                        className={styles.conditionValues}
                        items={shown.map(({ value, label: text, option, isGone }) => ({
                            id: value,
                            label: text,
                            textValue: isGone ? `${text}, ${m.automation_condition_gone()}` : text,
                            icon: isGone ? <CircleWarning aria-hidden /> : option?.icon,
                            color: isGone ? ('danger' as const) : undefined,
                        }))}
                        onRemove={isReadOnly ? undefined : keys => remove(String([...keys][0]))}
                    />
                )}
                {isReadOnly ? (
                    shown.length === 0 && (
                        <Text variant="sm" color="secondary">
                            {m.automation_condition_any()}
                        </Text>
                    )
                ) : (
                    <PopoverTrigger>
                        <Button
                            ref={add}
                            size="sm"
                            variant="bordered"
                            iconOnly={shown.length > 0}
                            aria-label={m.automation_condition_add({ name: label })}
                        >
                            <Plus />
                            {shown.length === 0 && m.automation_condition_any()}
                        </Button>
                        <Popover placement="bottom start" className={styles.conditionPicker} data-picker-popover="">
                            <PickerList
                                options={options ?? []}
                                selectedIds={shown.flatMap(({ option }) => option?.id ?? [])}
                                loading={!options && !failure}
                                empty={!options && failure ? m.automation_conditions_failed() : undefined}
                                aria-label={label}
                                placeholder={FIND[name]()}
                                onPick={toggle}
                            />
                        </Popover>
                    </PopoverTrigger>
                )}
            </div>
        </Field>
    );
});
