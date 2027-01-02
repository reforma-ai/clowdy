import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Radio, RadioGroup } from '@clowdy/components/Radio';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronLeft } from '@clowdy/icons/14';
import { useState } from 'react';

import styles from './BranchPicker.module.css';
import { canCreate, newBranchStarts, START_WORDS } from './branchChoices';
import { SwitchReasons } from './SwitchReasons';

import type { GitSwitchStart } from '@clowdy/protocol';
import type { BranchSwitch } from './BranchSwitch';
import type { NewBranchStarts } from './branchChoices';

/** What one start of the form is called, and what it is for. */
function Choice({ start, name }: { start: GitSwitchStart; name: string | undefined }) {
    const words = START_WORDS[start];

    return (
        <span className={styles.choice}>
            <Text weight="medium" wrap="anywhere">
                {words.label(name)}
            </Text>
            <Text variant="xs" color="secondary">
                {words.description}
            </Text>
        </span>
    );
}

/** Ask for a name and offer a base choice when the starting points differ. */
export function NewBranchForm({
    model,
    onBack,
    onSwitched,
    createOnly = false,
}: {
    model: BranchSwitch;
    onBack: () => void;
    onSwitched: (branch: string) => void;
    createOnly?: boolean;
}) {
    const [name, setName] = useState('');
    const [selectedStart, setSelectedStart] = useState<GitSwitchStart>();
    const [submittedStarts, setSubmittedStarts] = useState<NewBranchStarts>();
    const pending = submittedStarts !== undefined;
    const starts = submittedStarts ?? newBranchStarts(model.listing, model.facts.status.value);
    const start =
        selectedStart && starts[selectedStart] !== undefined
            ? selectedStart
            : starts.default !== undefined
              ? 'default'
              : 'current';
    const ready = canCreate(name, start, starts) && model.canStartCreation && !model.busy && !pending;

    const create = async () => {
        if (!ready) return;

        const branch = name.trim();
        setSubmittedStarts(starts);
        try {
            const outcome = await model.switchTo(branch, { start }, createOnly);

            if (outcome.ok && outcome.result.warning === undefined) onSwitched(branch);
        } finally {
            setSubmittedStarts(undefined);
        }
    };

    return (
        <form
            className={styles.form}
            onSubmit={event => {
                event.preventDefault();
                void create();
            }}
        >
            <div className={styles.formHeader}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_workspace_back_to_the_branches()}
                    onPress={onBack}
                >
                    <ChevronLeft aria-hidden="true" />
                </Button>
                <Text className={styles.formTitle}>{m.desktop_workspace_create_a_branch()}</Text>
            </div>

            <div className={styles.formContent}>
                <FormField layout="vertical" size="sm">
                    <FormField.Label>{m.desktop_workspace_name()}</FormField.Label>
                    <Input
                        type="text"
                        size="sm"
                        variant="bordered"
                        aria-label={m.desktop_workspace_name()}
                        value={name}
                        onChange={setName}
                        isReadOnly={pending}
                        placeholder="feature/new-thing"
                        autoFocus
                        spellCheck={false}
                        autoCapitalize="off"
                    />
                </FormField>

                {starts.default !== undefined && starts.current !== undefined && (
                    <div className={styles.startField}>
                        <Text variant="sm" id="new-branch-start">
                            {m.desktop_branch_create_from()}
                        </Text>
                        <RadioGroup
                            size="sm"
                            className={styles.choices}
                            aria-labelledby="new-branch-start"
                            value={start}
                            isReadOnly={pending}
                            onChange={value => setSelectedStart(value as GitSwitchStart)}
                        >
                            <Radio value="default" className={styles.radio}>
                                <Choice start="default" name={starts.default} />
                            </Radio>
                            <Radio value="current" className={styles.radio}>
                                <Choice start="current" name={starts.current} />
                            </Radio>
                        </RadioGroup>
                    </div>
                )}

                <SwitchReasons model={model} />

                <div className={styles.actions}>
                    <Button type="submit" color="primary" size="sm" isDisabled={!pending && !ready} isPending={pending}>
                        {m.desktop_workspace_create_branch()}
                    </Button>
                </div>
            </div>
        </form>
    );
}
