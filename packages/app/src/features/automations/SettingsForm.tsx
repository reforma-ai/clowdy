import { Input } from '@clowdy/components/Input';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, CircleCheck, CircleWarning } from '@clowdy/icons/14';
import {
    AUTOMATION_WORK_RESULTS,
    type AutomationWhere,
    type AutomationWork,
    DEFAULT_AUTOMATION_RUN_MINUTES,
    DEFAULT_AUTOMATION_SCRIPT_MINUTES,
    MAX_AUTOMATION_RUN_MINUTES,
    MAX_AUTOMATION_SCRIPT_MINUTES,
    normalizeAutomationReview,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { useAutomationReadiness } from '../automationDevices';
import { checkLines, fixerText } from '../automationDevices/readinessText';
import styles from './Automations.module.css';
import { useAutomations } from './context';
import { hasEvents } from './eventServices';
import { ChoiceField, Field, NumberField, SwitchField } from './fields';
import { patched } from './flowEdit';
import { RESULT_LABELS, warningText } from './text';

import type { AutomationDraft } from './draft';
import type { SpaceChoices } from './useSpaceChoices';

/** What holds for the whole automation: its name, where it works, and the rules the agents work by. */
export const SettingsForm = observer(function SettingsForm({
    draft,
    choices: { machines, folders },
    isReadOnly,
}: {
    draft: AutomationDraft;
    choices: SpaceChoices;
    isReadOnly: boolean;
}) {
    const { document } = draft;
    const { where = {}, work = {}, limits = {} } = document;
    const review = normalizeAutomationReview(work.review);
    const resultWarning = draft.warningAt('work.result');
    const machine = machines?.find(({ name }) => name === where.device);

    const setWhere = (patch: Partial<AutomationWhere>) =>
        draft.change(patched(document, { where: patched(where, patch) }));
    const setWork = (patch: Partial<AutomationWork>) => draft.change(patched(document, { work: patched(work, patch) }));

    return (
        <div className={styles.form}>
            <section className={styles.fields}>
                <Field draft={draft} path="name" label={m.automation_field_name()}>
                    <Input
                        type="text"
                        aria-label={m.automation_field_name()}
                        placeholder={m.automation_name_placeholder()}
                        value={document.name}
                        isDisabled={isReadOnly}
                        onChange={name => draft.change({ ...document, name })}
                    />
                </Field>
                <Field draft={draft} path="description" label={m.automation_field_description()}>
                    <Textarea
                        autoResize
                        rows={1}
                        className={styles.area}
                        aria-label={m.automation_field_description()}
                        placeholder={m.automation_description_placeholder()}
                        value={document.description ?? ''}
                        isDisabled={isReadOnly}
                        onChange={text => draft.change(patched(document, { description: text || undefined }))}
                    />
                </Field>
            </section>

            <FormSection title={m.automation_section_where()}>
                <div className={styles.device}>
                    <ChoiceField
                        draft={draft}
                        path="where.device"
                        label={m.automation_field_device()}
                        placeholder={m.automation_device_placeholder()}
                        choices={(machines ?? []).map(({ name, online, ownerName }) => ({
                            id: name,
                            label: name,
                            description: [
                                online ? m.automation_device_online() : m.automation_reason_offline(),
                                ...(ownerName ? [m.automation_device_owner({ name: ownerName })] : []),
                            ].join(', '),
                        }))}
                        value={where.device}
                        isDisabled={isReadOnly}
                        onChange={device => setWhere({ device })}
                    />
                    {machine && <DeviceReadiness key={machine.id} machineId={machine.id} folder={where.folder ?? ''} />}
                </div>
                <ChoiceField
                    draft={draft}
                    path="where.folder"
                    label={m.automation_field_folder()}
                    placeholder={draft.asks?.folder ? m.automation_issue_folder() : m.automation_folder_first()}
                    hint={folders?.length === 0 ? m.desktop_space_folders_empty() : undefined}
                    choices={(folders ?? []).map(({ name }) => ({ id: name, label: name }))}
                    value={where.folder}
                    isDisabled={isReadOnly || folders?.length === 0}
                    onChange={folder => setWhere({ folder })}
                />
                <Text variant="sm" color="secondary">
                    {m.automation_who_reads()}
                </Text>
                <ChoiceField
                    draft={draft}
                    path="where.checkout"
                    label={m.automation_field_checkout()}
                    hint={
                        where.checkout === 'existing'
                            ? m.automation_checkout_existing_hint()
                            : m.automation_checkout_new_hint()
                    }
                    choices={[
                        { id: 'new worktree', label: m.automation_checkout_new() },
                        { id: 'existing', label: m.automation_checkout_existing() },
                    ]}
                    value={where.checkout ?? 'new worktree'}
                    isDisabled={isReadOnly}
                    onChange={checkout => setWhere({ checkout: checkout as AutomationWhere['checkout'] })}
                />
                <ChoiceField
                    draft={draft}
                    path="where.chat"
                    label={m.automation_field_chat()}
                    hint={
                        where.chat !== 'same'
                            ? undefined
                            : hasEvents(document.triggers)
                              ? m.automation_chat_same_subject_hint()
                              : document.triggers.some(({ type }) => type === 'task')
                                ? m.automation_chat_same_task_hint()
                                : m.automation_chat_same_hint()
                    }
                    choices={[
                        { id: 'new', label: m.automation_chat_new() },
                        { id: 'same', label: m.automation_chat_same() },
                    ]}
                    value={where.chat ?? 'new'}
                    isDisabled={isReadOnly}
                    onChange={chat =>
                        setWhere({
                            chat: chat as AutomationWhere['chat'],
                            // Two runs cannot share one chat, so the later one cannot work beside the first.
                            ...(chat === 'same' && where.overlap === 'alongside' && { overlap: undefined }),
                        })
                    }
                />
                {where.chat !== 'same' && (
                    <ChoiceField
                        draft={draft}
                        path="where.overlap"
                        label={m.automation_field_overlap()}
                        choices={[
                            { id: 'alongside', label: m.automation_overlap_alongside() },
                            { id: 'cancel', label: m.automation_overlap_cancel() },
                        ]}
                        value={where.overlap ?? 'alongside'}
                        isDisabled={isReadOnly}
                        onChange={overlap => setWhere({ overlap: overlap as AutomationWhere['overlap'] })}
                    />
                )}
            </FormSection>

            <FormSection title={m.automation_section_work()}>
                <SwitchField
                    label={m.automation_work_ask()}
                    hint={work.ask === false ? m.automation_work_ask_off() : m.automation_work_ask_on()}
                    isSelected={work.ask !== false}
                    isDisabled={isReadOnly}
                    onChange={ask => setWork({ ask })}
                />
                <SwitchField
                    label={m.automation_work_tests()}
                    isSelected={work.tests === true}
                    isDisabled={isReadOnly}
                    onChange={tests => setWork({ tests })}
                />
                <SwitchField
                    label={m.automation_work_review_code()}
                    isSelected={review.code}
                    isDisabled={isReadOnly}
                    onChange={code => setWork({ review: { ...review, code } })}
                />
                <SwitchField
                    label={m.automation_work_review_visual()}
                    isSelected={review.visual}
                    isDisabled={isReadOnly}
                    onChange={visual => setWork({ review: { ...review, visual } })}
                />
                <ChoiceField
                    draft={draft}
                    path="work.result"
                    label={m.automation_field_result()}
                    hint={
                        resultWarning
                            ? warningText(resultWarning)
                            : work.result === 'merge'
                              ? m.automation_result_merge_hint()
                              : undefined
                    }
                    choices={AUTOMATION_WORK_RESULTS.map(result => ({ id: result, label: RESULT_LABELS[result]() }))}
                    value={work.result ?? 'nothing'}
                    isDisabled={isReadOnly}
                    onChange={result => setWork({ result: result as AutomationWork['result'] })}
                />
            </FormSection>

            <FormSection title={m.automation_section_limits()}>
                <NumberField
                    draft={draft}
                    path="limits.run_minutes"
                    label={m.automation_limit_run()}
                    hint={m.automation_limit_run_hint()}
                    value={limits.run_minutes}
                    placeholder={String(DEFAULT_AUTOMATION_RUN_MINUTES)}
                    max={MAX_AUTOMATION_RUN_MINUTES}
                    isDisabled={isReadOnly}
                    onChange={value =>
                        draft.change(patched(document, { limits: patched(limits, { run_minutes: value }) }))
                    }
                />
                <NumberField
                    draft={draft}
                    path="limits.script_minutes"
                    label={m.automation_limit_script()}
                    value={limits.script_minutes}
                    placeholder={String(DEFAULT_AUTOMATION_SCRIPT_MINUTES)}
                    max={MAX_AUTOMATION_SCRIPT_MINUTES}
                    isDisabled={isReadOnly}
                    onChange={value =>
                        draft.change(patched(document, { limits: patched(limits, { script_minutes: value }) }))
                    }
                />
            </FormSection>
        </div>
    );
});

function FormSection({ title, children }: { title: string; children: React.ReactNode }) {
    return (
        <section className={styles.formSection} aria-label={title}>
            <Text as="h3" variant="heading-5">
                {title}
            </Text>
            <div className={styles.fields}>{children}</div>
        </section>
    );
}

/** Whether the chosen device can do the work, what is missing and who puts it right, and whose limits and GitHub the work goes on. */
const DeviceReadiness = observer(function DeviceReadiness({
    machineId,
    folder,
}: {
    machineId: string;
    folder: string;
}) {
    const { store } = useAutomations();
    const { backends, connectionId, teamId = '', spaceId, isAdmin } = store;
    const connection = backends.connections.find(({ id }) => id === connectionId);
    const { device, isChecking, hasFailed } = useAutomationReadiness(backends, isAdmin ? connection : undefined, {
        teamId,
        machineId,
        spaceId,
        folder,
    });

    // Cloud tells the readiness only to administrators, and nobody else can change the device.
    if (!isAdmin) return null;
    if (hasFailed)
        return (
            <Text variant="sm" color="secondary">
                {m.automation_readiness_failed()}
            </Text>
        );
    if (!device)
        return isChecking ? (
            <Text variant="sm" color="secondary">
                <Shimmer>{m.automation_readiness_checking()}</Shimmer>
            </Text>
        ) : null;

    const { readiness } = device;
    const problems = readiness.checks.filter(({ answer }) => answer !== 'yes');
    const accounts = readiness.checks
        .filter(({ id, answer }) => (id === 'agents' || id === 'git') && answer === 'yes')
        .flatMap(check => checkLines(check, readiness));
    return (
        <div className={styles.readiness} role="status">
            {problems.length === 0 ? (
                <span className={styles.check} data-answer="yes">
                    <CircleCheck aria-hidden />
                    <Text variant="sm">{m.automation_readiness_ready()}</Text>
                </span>
            ) : (
                problems.map(check => {
                    const fixer = fixerText(check, device.ownerName);
                    const Icon = check.answer === 'no' ? CircleWarning : AttentionCircle;
                    return (
                        <span key={check.id} className={styles.check} data-answer={check.answer}>
                            <Icon aria-hidden />
                            <span>
                                <Text as="span" variant="sm" className={styles.line}>
                                    {checkLines(check, readiness).join(', ')}
                                </Text>
                                {fixer && (
                                    <Text as="span" variant="sm" color="secondary" className={styles.line}>
                                        {fixer}
                                    </Text>
                                )}
                            </span>
                        </span>
                    );
                })
            )}
            {accounts.length > 0 && (
                <div>
                    {accounts.map(line => (
                        <Text key={line} as="p" variant="sm" color="secondary">
                            {line}
                        </Text>
                    ))}
                </div>
            )}
        </div>
    );
});
