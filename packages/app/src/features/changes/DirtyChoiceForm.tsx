import { Button } from '@clowdy/components/Button';
import { Radio, RadioGroup } from '@clowdy/components/Radio';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronLeft } from '@clowdy/icons/14';
import { useLayoutEffect, useRef, useState } from 'react';

import styles from './BranchPicker.module.css';

import type { BranchSwitch, DirtyChoice, DirtyPolicy } from './BranchSwitch';

/** One choice of the pane: its name, and what it does with the changes. */
function Choice({ label, description }: { label: string; description: string }) {
    return (
        <span className={styles.choice}>
            <Text weight="medium">{label}</Text>
            <Text variant="xs" color="secondary">
                {description}
            </Text>
        </span>
    );
}

/**
 * What happens to the changes in the tree on a switch or a new branch, asked in the branch popover before anything is sent: they stay with the branch they were made on, saved as its
 * stash, or they come along. Nothing is chosen for the person: the button is off until one is. The arrow back and Escape send nothing; the switch the person picked waits for nothing then.
 */
export function DirtyChoiceForm({
    model,
    choice,
    source,
    onSwitched,
}: {
    model: BranchSwitch;
    choice: DirtyChoice;
    /** The branch the changes were made on, the place's current one. */
    source: string | undefined;
    onSwitched: () => void;
}) {
    const [policy, setPolicy] = useState<DirtyPolicy>();
    const form = useRef<HTMLFormElement>(null);

    // The list or the form under the pane is hidden now, and its field had the focus: the first choice takes it.
    useLayoutEffect(() => {
        form.current?.querySelector<HTMLInputElement>('input[type="radio"]')?.focus({ preventScroll: true });
    }, []);

    /** Back to the list or the form, with the focus in its field again. */
    const cancel = () => {
        const layer = form.current?.closest('[data-modal-clickout-layer]');

        model.cancelChoice();
        requestAnimationFrame(() =>
            layer?.querySelector<HTMLInputElement>('input:not([type="radio"])')?.focus({ preventScroll: true })
        );
    };
    const creating = choice.create !== undefined;
    const pending = creating && model.running === choice.branch;
    const from = source ?? 'this branch';
    const action = creating ? m.desktop_workspace_create_branch() : 'Switch branch';

    const go = async () => {
        if (policy === undefined || model.busy) return;

        const outcome = await model.choose(policy);

        if (outcome.ok && outcome.result.warning === undefined) onSwitched();
    };

    return (
        <form
            ref={form}
            className={styles.form}
            aria-label={m.desktop_workspace_your_changes()}
            onSubmit={event => {
                event.preventDefault();
                void go();
            }}
        >
            <div className={styles.formHeader}>
                <Button
                    variant="filling"
                    color="secondary"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_workspace_back_without_switching()}
                    isDisabled={pending}
                    onPress={cancel}
                >
                    <ChevronLeft aria-hidden="true" />
                </Button>
                <Text className={styles.formTitle} truncate>
                    {creating ? `Create ${choice.branch}` : `Switch to ${choice.branch}`}
                </Text>
            </div>

            <div className={styles.formContent}>
                <Text variant="sm" color="secondary" id="dirty-choice-changes">
                    {choice.changes ? `${choice.changes} on ${from}` : `There are changes on ${from}`}
                </Text>
                <RadioGroup
                    size="sm"
                    className={styles.choices}
                    aria-labelledby="dirty-choice-changes"
                    value={policy ?? null}
                    isReadOnly={pending}
                    onChange={value => setPolicy(value as DirtyPolicy)}
                >
                    <Radio value="leave" className={styles.radio}>
                        <Choice
                            label={m.desktop_git_leave_changes({ name: from })}
                            description={m.desktop_workspace_they_are_saved_as_its_stash_ready_to_restore_when_you_come_back()}
                        />
                    </Radio>
                    <Radio value="carry" className={styles.radio}>
                        <Choice
                            label={m.desktop_git_bring_changes({ name: choice.branch })}
                            description={m.desktop_workspace_they_come_along_and_stay_uncommitted()}
                        />
                    </Radio>
                </RadioGroup>

                <div className={styles.actions}>
                    <Button
                        type="submit"
                        color="primary"
                        size="sm"
                        isDisabled={!pending && (policy === undefined || model.busy)}
                        isPending={pending}
                        disabledReason={policy === undefined ? m.desktop_git_changes_choice() : undefined}
                    >
                        {action}
                    </Button>
                </div>
            </div>
        </form>
    );
}
