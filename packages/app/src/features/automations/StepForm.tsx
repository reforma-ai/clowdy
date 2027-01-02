import { Input } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import * as m from '@clowdy/i18n/messages';
import {
    type AutomationAgentStep,
    type AutomationScriptStep,
    type AutomationStep,
    DEFAULT_AUTOMATION_SCRIPT_MINUTES,
    isAgentStep,
    MAX_AUTOMATION_SCRIPT_MINUTES,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import styles from './Automations.module.css';
import { ChoiceField, Field, NumberField, SwitchField } from './fields';
import { agentsBefore, updateStep } from './flowEdit';
import { issueText, stepTitle } from './text';

import type { AutomationDraft } from './draft';
import type { SpaceChoices } from './useSpaceChoices';

/** The settings of one step. */
export const StepForm = observer(function StepForm({
    draft,
    path,
    step,
    choices,
    isReadOnly,
}: {
    draft: AutomationDraft;
    path: string;
    step: AutomationStep;
    choices: SpaceChoices;
    isReadOnly: boolean;
}) {
    const own = draft.problemAt(path);
    return (
        <div className={styles.form}>
            {own && (
                <Text role="alert" variant="sm" color="danger">
                    {issueText(own)}
                </Text>
            )}
            <div className={styles.fields}>
                <Field draft={draft} path={`${path}.name`} label={m.automation_field_name()}>
                    <Input
                        type="text"
                        aria-label={m.automation_field_name()}
                        placeholder={stepTitle({ ...step, name: undefined })}
                        value={step.name ?? ''}
                        isDisabled={isReadOnly}
                        onChange={name => draft.change(updateStep(draft.document, path, { name: name || undefined }))}
                    />
                </Field>
                {isAgentStep(step) ? (
                    <AgentFields draft={draft} path={path} step={step} choices={choices} isReadOnly={isReadOnly} />
                ) : (
                    <ScriptFields draft={draft} path={path} step={step} isReadOnly={isReadOnly} />
                )}
            </div>
        </div>
    );
});

const AgentFields = observer(function AgentFields({
    draft,
    path,
    step,
    choices: { roles },
    isReadOnly,
}: {
    draft: AutomationDraft;
    path: string;
    step: AutomationAgentStep;
    choices: SpaceChoices;
    isReadOnly: boolean;
}) {
    const { document } = draft;
    const change = (patch: Partial<AutomationAgentStep>) =>
        draft.change(updateStep<AutomationAgentStep>(document, path, patch));
    const before = agentsBefore(document, path);
    const named = step.thread_of ?? step.continue;
    const chat = step.thread_of ? `thread:${step.thread_of}` : step.continue ? `continue:${step.continue}` : 'own';
    const chats = [
        { id: 'own', label: m.automation_chat_own(), description: m.automation_chat_own_hint() },
        ...before.flatMap(agent => [
            {
                id: `thread:${agent.agent}`,
                label: m.automation_thread_of({ name: stepTitle(agent) }),
                description: m.automation_thread_hint(),
            },
            {
                id: `continue:${agent.agent}`,
                label: m.automation_continues({ name: stepTitle(agent) }),
                description: m.automation_continue_hint(),
            },
        ]),
        // The step it names is gone or stands later now. The field says so, and shows what the document has.
        ...(named && !before.some(({ agent }) => agent === named)
            ? [
                  {
                      id: chat,
                      label: step.thread_of
                          ? m.automation_thread_of({ name: named })
                          : m.automation_continues({ name: named }),
                  },
              ]
            : []),
    ];

    return (
        <>
            <Field draft={draft} path={`${path}.do`} label={m.automation_field_instruction()}>
                <Textarea
                    autoResize
                    rows={5}
                    className={styles.area}
                    aria-label={m.automation_field_instruction()}
                    placeholder={m.automation_instruction_placeholder()}
                    value={step.do}
                    isDisabled={isReadOnly}
                    onChange={text => change({ do: text })}
                />
            </Field>
            <ChoiceField
                draft={draft}
                path={`${path}.role`}
                label={m.automation_field_role()}
                hint={m.automation_role_hint()}
                choices={roles.map(({ id, label, description }) => ({
                    id: label || id,
                    label: label || id,
                    description,
                }))}
                value={step.role ?? roles.find(({ id }) => id === 'default')?.label ?? 'Default'}
                isDisabled={isReadOnly}
                onChange={role => change({ role: role === 'Default' ? undefined : role })}
            />
            {(before.length > 0 || named) && (
                <ChoiceField
                    draft={draft}
                    path={step.thread_of ? `${path}.thread_of` : `${path}.continue`}
                    label={m.automation_field_chat()}
                    choices={chats}
                    value={chat}
                    isDisabled={isReadOnly}
                    onChange={next => {
                        const [kind, id] = [next.slice(0, next.indexOf(':')), next.slice(next.indexOf(':') + 1)];
                        change({
                            thread_of: kind === 'thread' ? id : undefined,
                            continue: kind === 'continue' ? id : undefined,
                            // An agent that goes on in a chat works where that chat does.
                            ...(kind === 'continue' && { folder: undefined }),
                        });
                    }}
                />
            )}
            {!step.continue && (
                <SwitchField
                    label={m.automation_own_copy()}
                    hint={m.automation_own_copy_hint()}
                    isSelected={step.folder === 'own copy'}
                    isDisabled={isReadOnly}
                    onChange={isOwn => change({ folder: isOwn ? 'own copy' : undefined })}
                />
            )}
        </>
    );
});

const ScriptFields = observer(function ScriptFields({
    draft,
    path,
    step,
    isReadOnly,
}: {
    draft: AutomationDraft;
    path: string;
    step: AutomationScriptStep;
    isReadOnly: boolean;
}) {
    const { document } = draft;
    const change = (patch: Partial<AutomationScriptStep>) =>
        draft.change(updateStep<AutomationScriptStep>(document, path, patch));
    const before = agentsBefore(document, path);
    const told = typeof step.if_fails === 'object' ? step.if_fails.tell : undefined;

    return (
        <>
            <Field
                draft={draft}
                path={`${path}.run`}
                label={m.automation_field_command()}
                hint={
                    draft.asks?.testStep === step.script
                        ? m.automation_test_command_hint()
                        : m.automation_command_hint()
                }
            >
                <Textarea
                    autoResize
                    rows={3}
                    className={styles.area}
                    textareaClassName={styles.command}
                    aria-label={m.automation_field_command()}
                    placeholder="bun run test"
                    spellCheck="false"
                    value={step.run}
                    isDisabled={isReadOnly}
                    onChange={run => change({ run })}
                />
            </Field>
            <ChoiceField
                draft={draft}
                path={`${path}.if_fails.tell`}
                label={m.automation_field_if_fails()}
                hint={step.if_fails === undefined ? m.automation_if_fails_nearest_hint() : undefined}
                choices={[
                    { id: 'nearest', label: m.automation_if_fails_nearest() },
                    { id: 'stop', label: m.automation_if_fails_stop() },
                    ...before.map(agent => ({
                        id: `tell:${agent.agent}`,
                        label: m.automation_if_fails_tell({ name: stepTitle(agent) }),
                    })),
                    ...(told && !before.some(({ agent }) => agent === told)
                        ? [{ id: `tell:${told}`, label: m.automation_if_fails_tell({ name: told }) }]
                        : []),
                ]}
                value={told ? `tell:${told}` : step.if_fails === 'stop' ? 'stop' : 'nearest'}
                isDisabled={isReadOnly}
                onChange={next =>
                    change({
                        if_fails: next === 'nearest' ? undefined : next === 'stop' ? 'stop' : { tell: next.slice(5) },
                    })
                }
            />
            <NumberField
                draft={draft}
                path={`${path}.timeout_minutes`}
                label={m.automation_field_time_limit()}
                value={step.timeout_minutes}
                placeholder={String(document.limits?.script_minutes ?? DEFAULT_AUTOMATION_SCRIPT_MINUTES)}
                max={MAX_AUTOMATION_SCRIPT_MINUTES}
                isDisabled={isReadOnly}
                onChange={value => change({ timeout_minutes: value })}
            />
        </>
    );
});
