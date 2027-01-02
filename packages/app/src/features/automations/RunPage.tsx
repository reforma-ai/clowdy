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
import { useOptionalRootStore } from '../../stores/hooks';
import { QuestionOfRun, UnusedAnswerNote, useTypedAnswers } from './AnswerParts';
import { AutomationChatView } from './AutomationChatView';
import styles from './Automations.module.css';
import { actOnRun } from './actions';
import { askedOf } from './answers';
import { useAutomations } from './context';
import { hasEvents, useServices } from './eventServices';
import { FlowGraph, TRIGGERS_NODE } from './FlowGraph';
import { FailedState, HeadTitle, PageNote, RunStateChip, SectionHead, StateIcon } from './parts';
import { waitingRunsOf } from './runNotifications';
import { SideSheet } from './SideSheet';
import { StepLog } from './StepLog';
import {
    answeredText,
    conditionsText,
    failureText,
    handedText,
    noteText,
    offlineText,
    runLine,
    runTriggerText,
    STEP_STATES,
    shownState,
    titleOfId,
    triggersText,
    usageFacts,
} from './text';
import { removeRunNotification } from './waitingRuns';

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

/** The step whose question has an answer on its way to the device. With several that ask, Cloud does not say which one it is for. */
function answeredStep({ wait, steps }: AutomationRunDetail): AutomationRunStepCopy | undefined {
    const waiting = steps.filter(({ state }) => state === 'waiting_user');
    return wait?.for === 'answer' && waiting.length === 1 ? waiting[0] : undefined;
}

/** One run: its graph with what each step does, and the chat or the log of the chosen one. */
export const RunPage = observer(function RunPage({ id }: { id: string }) {
    const { store, go } = useAutomations();
    const root = useOptionalRootStore();
    useEffect(() => store.followRun(id), [store, id]);
    const { value, failure } = store.runDetails.get(id) ?? {};
    const machineId = value?.device.machineId;
    useEffect(() => {
        if (machineId) removeRunNotification(store.connectionId, id, machineId);
    }, [store, id, machineId]);
    const run = value && withEndedSteps(value);
    const [chosen, setChosen] = useState<string | null>();
    const [acting, setActing] = useState<'cancel' | 'retry' | 'again'>();
    const services = useServices(store, hasEvents(value?.document.triggers ?? []));
    useTypedAnswers(value);
    useNow(5_000);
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
    const isForYou =
        root !== null && waitingRunsOf(root)?.items.some(item => item.run.id === run.id && item.kind !== 'failed');
    const isOver = isTerminalAutomationRunState(run.state);
    const automation = store.automations.find(item => item.id === run.automation.id);
    const isVerified = automation ? automation.version === automation.verifiedVersion : false;
    const cannotRepeat = run.automation.deleted
        ? m.automation_deleted_cannot_run()
        : store.listState === 'ready' && !isVerified
          ? m.automation_confirm_first()
          : run.task?.deleted
            ? m.automation_task_deleted()
            : undefined;
    // On a phone the drawer stands over the graph, so nothing opens by itself there.
    const selected = chosen === undefined ? firstStep(run) : (chosen ?? undefined);
    const step = run.steps.find(({ stepId }) => stepId === selected);
    const asking = run.wait?.for === 'person' ? run.wait : undefined;

    const act = async (action: 'cancel' | 'retry' | 'again') => {
        setActing(action);
        const next = await actOnRun(store, run, action);
        setActing(undefined);
        if (action === 'again' && next) go({ page: 'run', runId: next.id });
    };
    const cause = run.trigger.causedBy;
    const isStopping = run.cancelRequestedAt !== undefined;
    const canClose = isStopping && store.now() - run.cancelRequestedAt! > AUTOMATION_CLOSE_AFTER_MS;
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
                <RunStateChip state={state} isForYou={isForYou} />
                <div className={styles.headActions}>
                    {run.state === 'failed' && (
                        <Button
                            size="sm"
                            variant="bordered"
                            isPending={acting === 'retry'}
                            isDisabled={Boolean(cannotRepeat) || !run.device.online || run.projectId === undefined}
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
                    <RunFacts
                        run={run}
                        isShown={asking !== undefined && selected === asking.stepId}
                        onShow={asking?.stepId === undefined ? undefined : () => setChosen(asking.stepId!)}
                    />
                    <div className={styles.graph}>
                        <FlowGraph
                            document={run.document}
                            viewKey={run.id}
                            services={services}
                            selected={selected}
                            onSelect={setChosen}
                            viewOf={node =>
                                node.kind === 'triggers'
                                    ? { note: { text: runTriggerText(run), label: runTriggerText(run) } }
                                    : stepView(
                                          run.steps.find(({ stepId }) => stepId === node.id),
                                          run.steps,
                                          answeredStep(run)?.stepId === node.id
                                      )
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
                    <UnusedAnswerNote runId={run.id} />
                    {step ? (
                        <StepOfRun key={step.stepId} run={run} step={step} />
                    ) : selected === TRIGGERS_NODE ? (
                        <div className={styles.stepFacts}>
                            <Text variant="sm">{triggersText(run.document.triggers, undefined, services)}</Text>
                            <Text variant="sm" color="secondary">
                                {runTriggerText(run)}
                            </Text>
                            {run.trigger.when && run.document.triggers.length > 1 && (
                                <Text variant="sm" color="secondary" wrap="anywhere">
                                    {m.automation_started_fits({ conditions: conditionsText(run.trigger.when) })}
                                </Text>
                            )}
                            {cause !== undefined && (
                                <Button
                                    size="sm"
                                    variant="filled"
                                    color="secondary"
                                    onPress={() => go({ page: 'run', runId: cause })}
                                >
                                    {m.automation_open_cause()}
                                </Button>
                            )}
                        </div>
                    ) : null}
                </SideSheet>
            </div>
        </>
    );
});

function stepView(
    step: AutomationRunStepCopy | undefined,
    steps: readonly AutomationRunStepCopy[],
    isAnswered: boolean
): CardView {
    if (!step) return {};
    if (isAnswered) {
        const text = m.automation_state_waiting_device();
        return { icon: <StateIcon state="waiting_device" />, note: { text, label: text, color: 'secondary' } };
    }
    const { label, tone } = STEP_STATES[step.state];
    const time =
        step.startedAt !== undefined && step.finishedAt !== undefined
            ? formatDuration(step.finishedAt - step.startedAt)
            : undefined;
    const handed = handedText(step, steps);
    // What a person has to do comes before what happened to the script.
    if (handed && step.state !== 'waiting_user')
        return {
            icon: <StateIcon state={step.state === 'succeeded' ? 'handed' : step.state} />,
            note: {
                text: handed,
                label: [handed, time].filter(Boolean).join(', '),
                color: step.state === 'failed' ? 'danger' : 'secondary',
            },
        };
    return {
        icon: <StateIcon state={step.state} />,
        note: {
            text: step.state === 'succeeded' && time ? time : label(),
            label: [handed, label(), time].filter(Boolean).join(', '),
            color: tone === 'danger' ? 'danger' : tone === 'accent' ? 'accent' : 'secondary',
        },
    };
}

/** What Cloud knows of a run, readable whether or not its device is there. */
function RunFacts({
    run,
    isShown,
    onShow,
}: {
    run: AutomationRunDetail;
    /** The step that waits is the chosen one. On a narrow page its part is still closed. */
    isShown: boolean;
    onShow?: () => void;
}) {
    const now = useNow();
    const { openTask } = useAutomations();
    const { task } = run;
    const taskName = task ? `${task.key} ${task.title}` : '';
    const isOver = isTerminalAutomationRunState(run.state);
    const text = run.state === 'failed' ? failureText(run) : isOver ? run.result : undefined;
    const line = runLine(run);
    const note = noteText(run);
    const facts = [
        runTriggerText(run),
        formatMessageTime(run.createdAt, now),
        run.device.name,
        ...(run.checkout ? [commitText(run.checkout)] : []),
        ...(run.git
            ? [run.git === 'organization' ? m.automation_run_git_organization() : m.automation_run_git_device()]
            : []),
        ...(run.workMs > 0 ? [m.automation_run_took({ time: formatDuration(run.workMs) })] : []),
        ...usageFacts(run.usage),
    ];
    const subject = run.trigger.event?.subject;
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
            {onShow && (
                <Button size="sm" color="primary" className={isShown ? styles.narrowClose : undefined} onPress={onShow}>
                    {askedOf(run) ? m.automation_answer() : m.automation_open_chat()}
                </Button>
            )}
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
            {(task || subject?.url || run.pullRequests.length > 0) && (
                <div className={styles.links}>
                    {subject?.url && (
                        <Button
                            size="sm"
                            variant="filled"
                            color="secondary"
                            truncate
                            href={subject.url}
                            target="_blank"
                            rel="noreferrer"
                        >
                            {subject.title}
                            <ArrowUpRight aria-hidden />
                        </Button>
                    )}
                    {task &&
                        (task.deleted || !openTask ? (
                            <Text variant="sm" color="secondary" wrap="anywhere">
                                {task.deleted ? m.automation_run_task_deleted({ task: taskName }) : taskName}
                            </Text>
                        ) : (
                            <Button
                                size="sm"
                                variant="filled"
                                color="secondary"
                                truncate
                                aria-label={m.automation_run_open_task({ task: taskName })}
                                onPress={() => openTask(task.id)}
                            >
                                {taskName}
                            </Button>
                        ))}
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

const commitText = ({ commit, isForeign }: NonNullable<AutomationRunDetail['checkout']>): string =>
    (isForeign ? m.automation_run_commit_fork : m.automation_run_commit)({ commit: commit.slice(0, 7) });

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
    const question = run.wait?.for === 'person' && run.wait.stepId === step.stepId ? run.wait.question : undefined;
    const isAnswered = answeredStep(run)?.stepId === step.stepId;
    const answer = isAnswered && run.wait?.for === 'answer' ? run.wait.answer : undefined;
    const handed = handedText(step, run.steps);
    const isEnded = step.state === 'succeeded' || step.state === 'failed';
    const facts = [
        ...(handed ? [handed] : []),
        ...(handed && isEnded
            ? []
            : [isAnswered ? m.automation_state_waiting_device() : STEP_STATES[step.state].label()]),
        ...(step.startedAt !== undefined && step.finishedAt !== undefined
            ? [m.automation_run_took({ time: formatDuration(step.finishedAt - step.startedAt) })]
            : []),
        ...(step.exitCode !== undefined ? [m.automation_exit_code({ code: step.exitCode })] : []),
        ...(step.attempts > 1 ? [m.automation_attempts({ count: step.attempts })] : []),
        ...usageFacts(step.usage),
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
                {handed && step.result && run.device.online && (
                    <Text variant="sm" wrap="anywhere" whitespace="pre-line">
                        {step.result}
                    </Text>
                )}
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
                                ? m.automation_answer_offline()
                                : answer
                                  ? m.automation_answer_on_its_way({ answered: answeredText(answer) })
                                  : step.kind === 'agent'
                                    ? m.automation_chat_when_online()
                                    : m.automation_log_when_online()}
                        </Text>
                    </div>
                    {question && <QuestionOfRun run={run} asked={question} />}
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
                    run={run}
                    question={question}
                />
            ) : (
                <PanelLoadingState label={m.automation_chat_opening()} />
            )}
        </>
    );
});
