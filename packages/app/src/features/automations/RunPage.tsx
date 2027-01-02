import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import {
    AUTOMATION_CLOSE_AFTER_MS,
    type AutomationRunDetail,
    type AutomationRunStepCopy,
    isTerminalAutomationRunState,
} from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { formatDuration, formatMessageTime } from '../../shared/time';
import { useNow } from '../../shared/useNow';
import { AutomationChatView } from './AutomationChatView';
import styles from './Automations.module.css';
import { actOnRun } from './actions';
import { useAutomations } from './context';
import { FlowGraph, TRIGGERS_NODE } from './FlowGraph';
import { FailedState, HeadTitle, PageNote, RunStateChip, SectionHead, StateIcon } from './parts';
import { SideSheet } from './SideSheet';
import { StepLog } from './StepLog';
import {
    costText,
    failureText,
    noteText,
    offlineText,
    runLine,
    runTriggerText,
    STEP_STATES,
    shownState,
    titleOfId,
    tokensText,
    triggersText,
} from './text';

import type { CardView } from './FlowGraph';

/** The step a person wants to see first: what asks them, what works, what broke, else how it ended. */
export function firstStep(run: AutomationRunDetail): string | undefined {
    const inState = (...states: AutomationRunStepCopy['state'][]) =>
        run.steps.find(step => states.includes(step.state))?.stepId;
    const asked = run.wait?.for === 'person' ? run.wait.stepId : undefined;
    return (
        asked ??
        inState('waiting_user') ??
        inState('running', 'retrying') ??
        inState('failed') ??
        run.steps.findLast(step => step.attempts > 0)?.stepId
    );
}

/** A run closed without waiting for its device keeps the last news of its steps. None of them is shown at work in a run that is over. */
function withEndedSteps(run: AutomationRunDetail): AutomationRunDetail {
    if (!isTerminalAutomationRunState(run.state)) return run;
    const steps = run.steps.map(step =>
        ['running', 'retrying', 'waiting_user'].includes(step.state) ? { ...step, state: 'cancelled' as const } : step
    );
    return { ...run, steps };
}

/** One run: its graph with what each step does, and the chat or the log of the chosen one. */
export const RunPage = observer(function RunPage({ id }: { id: string }) {
    const { store, go } = useAutomations();
    useEffect(() => store.followRun(id), [store, id]);
    const { value, failure } = store.runDetails.get(id) ?? {};
    const run = value && withEndedSteps(value);
    const [chosen, setChosen] = useState<string | null>();
    const [acting, setActing] = useState<'cancel' | 'retry' | 'again'>();
    const now = useNow(5_000);
    const back = () => go({ page: 'runs' });

    if (!run)
        return (
            <>
                <SectionHead onBack={back} backLabel={m.automation_back_to_runs()}>
                    <HeadTitle>{m.automation_run_one()}</HeadTitle>
                </SectionHead>
                {failure ? (
                    <FailedState failure={failure} onRetry={() => void store.readRun(id)} />
                ) : (
                    <PanelLoadingState label={m.automation_loading_run()} />
                )}
            </>
        );

    const state = shownState(run);
    const isOver = isTerminalAutomationRunState(run.state);
    const automation = store.automations.find(item => item.id === run.automation.id);
    const isVerified = automation ? automation.version === automation.verifiedVersion : false;
    const cannotRepeat = run.automation.deleted
        ? m.automation_deleted_cannot_run()
        : store.listState === 'ready' && !isVerified
          ? m.automation_confirm_first()
          : undefined;
    // On a phone the drawer stands over the graph, so nothing opens by itself there.
    const selected = chosen === undefined ? firstStep(run) : (chosen ?? undefined);
    const step = run.steps.find(({ stepId }) => stepId === selected);

    const act = async (action: 'cancel' | 'retry' | 'again') => {
        setActing(action);
        const next = await actOnRun(store, run, action);
        setActing(undefined);
        if (action === 'again' && next) go({ page: 'run', runId: next.id });
    };
    const isStopping = run.cancelRequestedAt !== undefined;
    const canClose = isStopping && now - run.cancelRequestedAt! > AUTOMATION_CLOSE_AFTER_MS;
    const askClose = () =>
        openConfirmModal({
            title: m.automation_close_title(),
            message: m.automation_close_message({ device: run.device.name }),
            confirmLabel: m.automation_close_run(),
            cancelLabel: m.automation_close_keep(),
            destructive: true,
            onConfirm: () => act('cancel'),
        });
    const askCancel = () =>
        openConfirmModal({
            title: m.automation_cancel_title(),
            message: m.automation_cancel_message(),
            confirmLabel: m.automation_cancel_run(),
            cancelLabel: m.automation_keep_running(),
            destructive: true,
            onConfirm: () => act('cancel'),
        });

    return (
        <>
            <SectionHead onBack={back} backLabel={m.automation_back_to_runs()}>
                <HeadTitle>{run.automation.name}</HeadTitle>
                <RunStateChip state={state} />
                <div className={styles.headActions}>
                    {run.state === 'failed' && (
                        <Button
                            size="sm"
                            variant="bordered"
                            isPending={acting === 'retry'}
                            isDisabled={Boolean(cannotRepeat) || !run.device.online || run.failure === 'device_offline'}
                            disabledReason={
                                cannotRepeat ??
                                (run.projectId === undefined
                                    ? m.automation_retry_never_started()
                                    : m.automation_retry_needs_device())
                            }
                            tooltip={m.automation_retry_hint()}
                            onPress={() => void act('retry')}
                        >
                            {m.desktop_retry()}
                        </Button>
                    )}
                    {isOver ? (
                        <Button
                            size="sm"
                            isPending={acting === 'again'}
                            isDisabled={Boolean(cannotRepeat)}
                            disabledReason={cannotRepeat}
                            onPress={() => void act('again')}
                        >
                            {m.automation_run_again()}
                        </Button>
                    ) : (
                        <Button
                            size="sm"
                            variant="bordered"
                            isPending={acting === 'cancel'}
                            isDisabled={isStopping && !canClose}
                            disabledReason={m.automation_close_later({ device: run.device.name })}
                            onPress={canClose ? askClose : askCancel}
                        >
                            {canClose ? m.automation_close_run() : m.automation_cancel_run()}
                        </Button>
                    )}
                </div>
            </SectionHead>
            {failure && <PageNote title={m.automation_cloud_away()} />}
            <div className={styles.body}>
                <div className={styles.main}>
                    <RunFacts run={run} />
                    <div className={styles.graph}>
                        <FlowGraph
                            document={run.document}
                            viewKey={run.id}
                            selected={selected}
                            onSelect={setChosen}
                            viewOf={node =>
                                node.kind === 'triggers'
                                    ? { note: { text: runTriggerText(run), label: runTriggerText(run) } }
                                    : stepView(run.steps.find(({ stepId }) => stepId === node.id))
                            }
                        />
                    </div>
                </div>
                <SideSheet
                    title={step ? (step.name ?? titleOfId(step.stepId)) : m.automation_starts()}
                    isOpen={chosen !== undefined && chosen !== null}
                    isPinned={selected !== undefined}
                    onClose={() => setChosen(null)}
                >
                    {step ? (
                        <StepOfRun key={step.stepId} run={run} step={step} />
                    ) : selected === TRIGGERS_NODE ? (
                        <div className={styles.stepFacts}>
                            <Text variant="sm">{triggersText(run.document.triggers)}</Text>
                            <Text variant="sm" color="secondary">
                                {runTriggerText(run)}
                            </Text>
                        </div>
                    ) : null}
                </SideSheet>
            </div>
        </>
    );
});

function stepView(step: AutomationRunStepCopy | undefined): CardView {
    if (!step) return {};
    const { label, tone } = STEP_STATES[step.state];
    const time =
        step.startedAt !== undefined && step.finishedAt !== undefined
            ? formatDuration(step.finishedAt - step.startedAt)
            : undefined;
    return {
        icon: <StateIcon state={step.state} />,
        note: {
            text: step.state === 'succeeded' && time ? time : label(),
            label: [label(), time].filter(Boolean).join(', '),
            color: tone === 'danger' ? 'danger' : tone === 'accent' ? 'accent' : 'secondary',
        },
    };
}

/** What Cloud knows of a run, readable whether or not its device is there. */
function RunFacts({ run }: { run: AutomationRunDetail }) {
    const now = useNow();
    const isOver = isTerminalAutomationRunState(run.state);
    const text = run.state === 'failed' ? failureText(run) : isOver ? run.result : undefined;
    const line = runLine(run);
    const note = noteText(run);
    const facts = [
        runTriggerText(run),
        formatMessageTime(run.createdAt, now),
        run.device.name,
        ...(run.workMs > 0 ? [m.automation_run_took({ time: formatDuration(run.workMs) })] : []),
        ...(run.usage ? [tokensText(run.usage), costText(run.usage)] : []),
    ];
    return (
        <div className={styles.facts}>
            <Text
                variant="md"
                wrap="anywhere"
                whitespace="pre-line"
                color={run.state === 'failed' ? 'danger' : undefined}
                className={styles.factsText}
            >
                {text ?? line}
            </Text>
            <div className={styles.factsLine}>
                {facts.map(fact => (
                    <Text key={fact} variant="sm" color="secondary">
                        {fact}
                    </Text>
                ))}
            </div>
            {!isOver && !run.device.online && line !== offlineText(run) && run.wait?.for !== 'device' && (
                <Text variant="sm" color="warning">
                    {offlineText(run)}
                </Text>
            )}
            {note && (
                <Text variant="sm" color="secondary">
                    {note}
                </Text>
            )}
            <Text variant="sm" color="secondary">
                {m.automation_who_reads()}
            </Text>
            {run.pullRequests.length > 0 && (
                <div className={styles.links}>
                    {run.pullRequests.map(({ url, text, number, repo }) =>
                        url ? (
                            <Button
                                key={url}
                                size="sm"
                                variant="filled"
                                color="secondary"
                                href={url}
                                target="_blank"
                                rel="noreferrer"
                            >
                                {repo ? `${repo} #${number}` : `#${number}`}
                                <ArrowUpRight aria-hidden />
                            </Button>
                        ) : (
                            <Text key={text} variant="sm" wrap="anywhere">
                                {text}
                            </Text>
                        )
                    )}
                </div>
            )}
        </div>
    );
}

/** The chosen step: what Cloud has of it, and its chat or its log from the device. */
const StepOfRun = observer(function StepOfRun({
    run,
    step,
}: {
    run: AutomationRunDetail;
    step: AutomationRunStepCopy;
}) {
    const hasStarted = step.attempts > 0 || step.state === 'running';
    const isWorking = step.state === 'running' || step.state === 'retrying';
    const isActive = isWorking || step.state === 'waiting_user';
    const question =
        run.wait?.for === 'person' && run.wait.stepId === step.stepId && !run.device.online
            ? run.wait.question
            : undefined;
    const facts = [
        STEP_STATES[step.state].label(),
        ...(step.startedAt !== undefined && step.finishedAt !== undefined
            ? [m.automation_run_took({ time: formatDuration(step.finishedAt - step.startedAt) })]
            : []),
        ...(step.exitCode !== undefined ? [m.automation_exit_code({ code: step.exitCode })] : []),
        ...(step.attempts > 1 ? [m.automation_attempts({ count: step.attempts })] : []),
        ...(step.usage ? [tokensText(step.usage), costText(step.usage)] : []),
    ];

    return (
        <>
            <div className={styles.stepFacts}>
                <div className={styles.factsLine}>
                    {facts.map(fact => (
                        <Text key={fact} variant="sm" color="secondary">
                            {fact}
                        </Text>
                    ))}
                </div>
                {step.error && (
                    <Text variant="sm" color="danger" wrap="anywhere" whitespace="pre-line">
                        {step.error}
                    </Text>
                )}
            </div>
            {!hasStarted ? (
                <PanelEmptyState
                    label={
                        step.state === 'pending' && !isTerminalAutomationRunState(run.state)
                            ? m.automation_step_not_started()
                            : m.automation_step_did_not_run()
                    }
                />
            ) : !run.device.online ? (
                <Scrollable className={styles.scroll} contentClass={styles.offline} edgeFade>
                    <div>
                        <Text as="p" variant="md" weight="medium">
                            {m.automation_device_offline({ device: run.device.name })}
                        </Text>
                        <Text as="p" variant="sm" color="secondary">
                            {question
                                ? m.automation_answer_when_online()
                                : step.kind === 'agent'
                                  ? m.automation_chat_when_online()
                                  : m.automation_log_when_online()}
                        </Text>
                    </div>
                    {question && (
                        <div className={styles.copy}>
                            <Text as="p" variant="md" weight="medium" wrap="anywhere">
                                {question.title}
                            </Text>
                            {question.questions.map(({ prompt, options }) => (
                                <div key={prompt}>
                                    <Text as="p" variant="sm" wrap="anywhere">
                                        {prompt}
                                    </Text>
                                    <ul className={styles.options}>
                                        {options.map(option => (
                                            <li key={option}>
                                                <Text variant="sm" color="secondary" wrap="anywhere">
                                                    {option}
                                                </Text>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            ))}
                        </div>
                    )}
                    {step.result && (
                        <div className={styles.copy}>
                            <Text as="p" variant="sm" weight="medium">
                                {m.automation_step_result()}
                            </Text>
                            <Text as="p" variant="sm" wrap="anywhere" whitespace="pre-line">
                                {step.result}
                            </Text>
                        </div>
                    )}
                </Scrollable>
            ) : step.kind === 'script' ? (
                <StepLog
                    machineId={run.device.machineId}
                    runId={run.id}
                    stepId={step.stepId}
                    isWorking={isWorking}
                    finishedAt={step.finishedAt}
                />
            ) : step.chatId ? (
                <AutomationChatView
                    machineId={run.device.machineId}
                    projectId={run.projectId}
                    chatId={step.chatId}
                    isWorking={isWorking}
                    isActive={isActive}
                />
            ) : (
                <PanelLoadingState label={m.automation_chat_opening()} />
            )}
        </>
    );
});
