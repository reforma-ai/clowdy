import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { Radio, RadioGroup } from '@clowdy/components/Radio';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronLeft } from '@clowdy/icons/14';
import { useState } from 'react';

import styles from './BranchPicker.module.css';
import { canCreate, START_WORDS } from './branchChoices';
import { SwitchReasons } from './SwitchReasons';

import type { GitSwitchStart } from '@clowdy/protocol';
import type { BranchSwitch } from './BranchSwitch';
import type { NewBranchStarts } from './branchChoices';

/** What one start of the form is called, and what it is for. */
function Choice({ start, name }: { start: GitSwitchStart; name: string | undefined }) {
    const words = START_WORDS[start];

    return (
        <span className={styles.choice}>
            <Text weight="medium">{words.label(name)}</Text>
            <Text variant="xs" color="secondary">
                {words.description}
            </Text>
        </span>
    );
}

/** The form of a new branch, in GitHub Desktop's words: a name, and `Create branch based on…` the default branch or the current one. Enter creates it; a refusal is shown under the choices, and nothing closes. */
export function NewBranchForm({
    model,
    starts,
    onBack,
    onSwitched,
    createOnly = false,
}: {
    model: BranchSwitch;
    starts: NewBranchStarts;
    onBack: () => void;
    onSwitched: (branch: string) => void;
    createOnly?: boolean;
}) {
    const [name, setName] = useState('');
    const [start, setStart] = useState<GitSwitchStart>(starts.default === undefined ? 'current' : 'default');
    const ready = canCreate(name, start, starts) && !model.busy;

    const create = async () => {
        if (!ready) return;

        const outcome = await model.switchTo(name.trim(), { start }, createOnly);

        if (outcome.ok && outcome.result.warning === undefined) onSwitched(name.trim());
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
                        placeholder="feature/new-thing"
                        autoFocus
                        spellCheck={false}
                        autoCapitalize="off"
                    />
                </FormField>

                <div className={styles.startField}>
                    <Text variant="sm" id="new-branch-start">
                        {m.desktop_branch_create_from()}
                    </Text>
                    <RadioGroup
                        size="sm"
                        className={styles.choices}
                        aria-labelledby="new-branch-start"
                        value={start}
                        onChange={value => setStart(value as GitSwitchStart)}
                    >
                        <Radio value="default" className={styles.radio} isDisabled={starts.default === undefined}>
                            <Choice start="default" name={starts.default} />
                        </Radio>
                        <Radio value="current" className={styles.radio} isDisabled={starts.current === undefined}>
                            <Choice start="current" name={starts.current} />
                        </Radio>
                    </RadioGroup>
                </div>

                <SwitchReasons model={model} />

                <div className={styles.actions}>
                    <Button type="submit" color="primary" size="sm" isDisabled={!ready} isPending={model.busy}>
                        {m.desktop_workspace_create_branch()}
                    </Button>
                </div>
            </div>
        </form>
    );
}
