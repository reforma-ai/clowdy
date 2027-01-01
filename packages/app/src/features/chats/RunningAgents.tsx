import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Collapsible, CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Robot2, Terminal } from '@clowdy/icons/14';
import { isTerminalRunStatus, shownRunStatus } from '@clowdy/protocol';
import { use, useState } from 'react';

import { formatDuration, formatTime } from '../../shared';
import { i18nDaemon } from '../../shared/i18nDaemon';
import { RUN_STATUS_VIEW } from '../../shared/runStatus';
import { useNow } from '../../shared/useNow';
import { useProjectState, useProjectUi, useRootStore, useRunStream } from '../../stores';
import { ChatIcon } from '../agents/ChatIcon';
import { openChat } from './archiveChat';
import {
    ComposerBanner,
    ComposerBannerHeader,
    ComposerBannerList,
    ComposerBannerRows,
    ComposerBannerStatus,
} from './ComposerBanner';
import { chatRunStatus, isRunActive } from './chatRun';
import { perform } from './commands';
import styles from './RunningAgents.module.css';
import {
    agentRowLabel,
    backgroundItemText,
    canStopAlone,
    drawnRows,
    MAX_AGENT_ROWS,
    type StripRow,
    summaryWork,
    workInProgress,
} from './runningAgentRows';
import listStyles from './SummaryBranchLists.module.css';
import { SummaryGroup, SummaryStack } from './SummaryRow';
import { ComposerBannerVariantContext, useCloseSummary } from './summaryContext';
import { useStopRun } from './useStopRun';
import { useSummaryListMotion } from './useSummaryListMotion';

import type { BackgroundItem, Chat, ChatId, Run, RunId } from '@clowdy/protocol';

function elapsedSince(startedAt: number | undefined, now: number | undefined): string | undefined {
    if (
        startedAt === undefined ||
        now === undefined ||
        !Number.isFinite(new Date(startedAt).getTime()) ||
        !Number.isFinite(new Date(now).getTime()) ||
        startedAt > now
    )
        return undefined;

    return formatDuration(Math.floor((now - startedAt) / 1000) * 1000);
}

/**
 * How many tools a run has called, once its whole stream is read: a count from a stream still loading would start low and jump.
 * `useAgentActivity` counts the same way but cannot tell a stream that is loading from one with no calls.
 */
function useToolCalls(runId: RunId | undefined): number | undefined {
    const stream = useRunStream(runId);

    return stream?.status === 'ready' ? stream.items.filter(item => item.body.kind === 'tool').length : undefined;
}

const callsText = (calls: number) => `${calls} ${calls === 1 ? 'call' : 'calls'}`;
const toolCallsText = (calls: number) => `${calls} ${calls === 1 ? 'tool call' : 'tool calls'}`;

function completedActivity(elapsed: string | undefined, finishedAt: number | undefined, calls: number | undefined) {
    const finished =
        finishedAt !== undefined && Number.isFinite(new Date(finishedAt).getTime())
            ? `Finished at ${formatTime(finishedAt)}`
            : undefined;
    return [elapsed ? `Worked ${elapsed}` : undefined, finished, calls === undefined ? undefined : toolCallsText(calls)]
        .filter(Boolean)
        .join(', ');
}

function agentsSummary(rows: ReturnType<typeof summaryWork>['rows']): string {
    const counts = new Map<string, number>();
    for (const { run } of rows) {
        const status = run ? chatRunStatus(run) : 'idle';
        counts.set(status, (counts.get(status) ?? 0) + 1);
    }

    const labels = [
        ['running', 'working'],
        ['waiting_user', 'waiting'],
        ['waiting_background', 'in background'],
        ['queued', 'queued'],
        ['blocked', 'blocked'],
        ['succeeded', 'finished'],
        ['failed', 'failed'],
        ['cancelled', 'cancelled'],
        ['interrupted', 'interrupted'],
        ['idle', 'idle'],
    ] as const;
    return labels
        .flatMap(([status, label]) => {
            const count = counts.get(status);
            return count ? [`${count} ${label}`] : [];
        })
        .join(', ');
}

/** Show status and live metrics in the summary without repeating Working. */
function summaryStatus(run: Run | undefined, progress: string) {
    const status = run && chatRunStatus(run);
    const label = status ? RUN_STATUS_VIEW[status].label : m.desktop_conversation_idle();

    if (status === 'succeeded')
        return {
            label,
            detail: (
                <Chip shape="pill" tone="success">
                    Done
                </Chip>
            ),
            progress: undefined,
        };

    if (status === 'running')
        return {
            label,
            detail: undefined,
            progress: progress ? (
                <Chip shape="pill" tone="accent">
                    {progress}
                </Chip>
            ) : undefined,
        };

    return { label, detail: label, progress };
}

function AgentRow({
    run,
    now,
    motion,
}: {
    run: Run;
    now: number;
    motion?: { key: string; phase: 'enter' | 'exit' | 'stable' };
}) {
    const ui = useProjectUi();
    const closeSummary = useCloseSummary();
    const summary = use(ComposerBannerVariantContext) === 'popover';
    const completed = summary && shownRunStatus(run) === 'succeeded';
    const calls = useToolCalls(run.origin === 'native' && (isRunActive(run) || completed) ? run.id : undefined);
    const { stop, isStopping } = useStopRun(run);
    const waiting = shownRunStatus(run) === 'waiting_user';
    const metrics: string[] = [];

    // Native runs are created for one invocation, so their first start is also the current start.
    const elapsed = elapsedSince(
        run.origin === 'native' ? run.startedAt : run.activeSince,
        !isTerminalRunStatus(run.status) ? now : run.finishedAt
    );
    if (elapsed) metrics.push(elapsed);
    if (calls !== undefined && (calls > 0 || completed))
        metrics.push(summary ? toolCallsText(calls) : callsText(calls));
    const progress = metrics.join(', ');
    const completedDetail = completed ? completedActivity(elapsed, run.finishedAt, calls) : undefined;
    const badge = summary ? summaryStatus(run, progress) : undefined;
    const detail = badge ? badge.detail : waiting ? m.desktop_conversation_waiting_for_you() : undefined;
    const detailLabel = badge ? badge.label : waiting ? m.desktop_conversation_waiting_for_you() : undefined;
    const name = agentRowLabel(run);
    const stoppable = !summary && isRunActive(run) && canStopAlone(run);

    return (
        <ComposerBannerStatus
            motion={motion}
            icon={<Robot2 />}
            detail={detail}
            detailTooltip={completedDetail || undefined}
            progress={badge ? badge.progress : progress}
            action={stoppable ? m.desktop_conversation_stop() : undefined}
            onAction={stoppable ? stop : undefined}
            isActionPending={isStopping}
            onPress={() => {
                ui.openRun(run.id);
                closeSummary();
            }}
            pressLabel={`Open ${name}${detailLabel ? `. ${detailLabel}` : ''}${!completed && progress ? `. ${progress}` : ''}`}
        >
            {name}
        </ComposerBannerStatus>
    );
}

function threadStatus(run: Run): string | undefined {
    switch (shownRunStatus(run)) {
        case 'waiting_user':
            return m.desktop_conversation_waiting_for_you();
        case 'waiting_background':
            return m.desktop_conversation_waiting_for_background_work();
        case 'queued':
            return m.desktop_conversation_waiting_for_a_free_slot();
        case 'blocked':
            return run.statusReason
                ? `Blocked: ${i18nDaemon(run.statusReason, run.statusReasonMessage)}`
                : m.desktop_conversation_blocked();
        default:
            return undefined;
    }
}

function ThreadRow({
    chat,
    run,
    now,
    motion,
}: {
    chat: Chat;
    run: Run | undefined;
    now: number;
    motion?: { key: string; phase: 'enter' | 'exit' | 'stable' };
}) {
    const closeSummary = useCloseSummary();
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const summary = use(ComposerBannerVariantContext) === 'popover';
    const completed = summary && run !== undefined && shownRunStatus(run) === 'succeeded';
    const calls = useToolCalls(run && (isRunActive(run) || completed) ? run.id : undefined);
    const { stop, isStopping } = useStopRun(run);
    const elapsed = elapsedSince(run?.activeSince, run && !isTerminalRunStatus(run.status) ? now : run?.finishedAt);
    const progress = [
        elapsed,
        calls === undefined ? undefined : summary ? toolCallsText(calls) : `${callsText(calls)} total`,
    ]
        .filter(Boolean)
        .join(', ');
    const completedDetail = completed ? completedActivity(elapsed, run.finishedAt, calls) : undefined;
    const badge = summary ? summaryStatus(run, progress) : undefined;
    const detail = badge ? badge.detail : run && threadStatus(run);
    const detailLabel = badge ? badge.label : detail;

    return (
        <ComposerBannerStatus
            motion={motion}
            // The thread's own mark, the provider's, as the chat list draws it; the strip says its state in words.
            icon={<ChatIcon chat={chat} run={run} showStatus={false} />}
            progress={badge ? badge.progress : progress}
            detail={detail}
            detailTooltip={completedDetail || undefined}
            action={!summary && isRunActive(run) ? m.desktop_conversation_stop() : undefined}
            onAction={!summary && isRunActive(run) ? stop : undefined}
            isActionPending={isStopping}
            onPress={() => {
                void openChat(root, project, ui, chat.id);
                closeSummary();
            }}
            pressLabel={`Open ${chat.title}${detailLabel ? `. ${detailLabel}` : ''}${!completed && progress ? `. ${progress}` : ''}`}
        >
            {chat.title}
        </ComposerBannerStatus>
    );
}

function AgentsHeader({ chatId, count }: { chatId: ChatId; count: number }) {
    const ui = useProjectUi();

    return (
        <ComposerBannerHeader
            expanded={!ui.agentsFolded(chatId)}
            onPress={() => ui.toggleAgentsFolded(chatId)}
            summary={
                <Text variant="xs" color="secondary">
                    {m.desktop_agents_running({ count })}
                </Text>
            }
        >
            {m.desktop_conversation_agents()}
        </ComposerBannerHeader>
    );
}

/**
 * A background command or task. Stop is offered only when the agent can cancel the item alone; it leaves the run and other work going.
 */
function BackgroundItems({ runId, items }: { runId: RunId; items: BackgroundItem[] }) {
    const root = useRootStore();
    const variant = use(ComposerBannerVariantContext);

    return (
        <GridList
            aria-label={m.desktop_conversation_background_work()}
            data-variant={variant}
            size="sm"
            keyboardNavigationBehavior="tab"
            className={styles.backgroundList}
        >
            {items.map(item => {
                const title = backgroundItemText(item);
                const stoppable = item.kind !== 'subagent' && item.canStopAlone === true;

                return (
                    <GridListItem
                        key={item.id}
                        id={item.id}
                        className={styles.status}
                        textValue={title}
                        icon={<Terminal />}
                        endAffix={
                            stoppable && (
                                <RowControls className={styles.backgroundAction}>
                                    <Button
                                        size="xs"
                                        variant="ghost"
                                        color="secondary"
                                        aria-label={backgroundItemText(item, 'stop')}
                                        onPress={() =>
                                            void perform(root, { type: 'run.stopBackground', runId, itemId: item.id })
                                        }
                                    >
                                        {m.desktop_conversation_stop()}
                                    </Button>
                                </RowControls>
                            )
                        }
                    >
                        <Text slot="label" variant="xs">
                            <Shimmer duration={1}>{title}</Shimmer>
                        </Text>
                    </GridListItem>
                );
            })}
        </GridList>
    );
}

function Row({ row, now }: { row: StripRow; now: number }) {
    return row.kind === 'agent' ? (
        <AgentRow run={row.run} now={now} />
    ) : (
        <ThreadRow chat={row.chat} run={row.run} now={now} />
    );
}

/**
 * The work of the chat that goes on now, one row each above the message box (Reforma's `ChatComposerSubagents`): under the "Agents" header
 * the native sub-agents of the orchestrator and the threads of the chat that work, oldest
 * first, each with its name and available progress (a sub-agent's row opens its run, a thread's row opens the thread's chat; Stop ends that one alone), then
 * a row for each background command or task (its Stop, when available, ends that item only). A sub-agent with a child run is shown only under Agents. Nothing while there is
 * none of these. Agents and stoppable background work have independent disclosures.
 */
export function RunningAgents({ chat }: { chat: Chat }) {
    const project = useProjectState();
    const ui = useProjectUi();
    const now = useNow(1000);
    const [commandsExpanded, setCommandsExpanded] = useState(false);
    const [allAgents, setAllAgents] = useState(false);
    const variant = use(ComposerBannerVariantContext);
    const { rows, orchestrator, background } = workInProgress(project, chat);
    const summary = summaryWork(project, chat);
    let remaining = MAX_AGENT_ROWS;
    const recentAgents = summary.rows.filter(({ run }) => {
        const status = run && shownRunStatus(run);
        if (status === 'running' || status === 'waiting_background' || status === 'waiting_user') return true;
        if (remaining === 0) return false;
        remaining -= 1;
        return true;
    });
    const summaryMotion = useSummaryListMotion(allAgents ? summary.rows : recentAgents, row => row.id);
    const agentsToggleLabel = allAgents
        ? m.desktop_conversation_show_fewer_agents()
        : m.desktop_conversation_show_all_agents({ count: summary.rows.length });
    const folded = ui.agentsFolded(chat.id) && rows.length > 0;
    // A fold hides what goes on, not what waits for the person.
    const waiting = drawnRows(rows, true);
    const waitingIds = new Set(waiting.map(row => row.id));
    const foldable = rows.filter(row => !waitingIds.has(row.id));

    if (variant === 'composer' && rows.length === 0 && background.length === 0) return null;

    const backgroundCount = new Set(background.map(item => item.id)).size;

    // In the summary popover the work is two groups of the summary's own format, with their rows listed: the folds are the plate's above the message box.
    if (variant === 'popover' && summaryMotion.rows.length === 0 && summary.background.length === 0) return null;

    if (variant === 'popover')
        return (
            <SummaryStack label={m.desktop_conversation_agents_and_background_work()}>
                {summaryMotion.rows.length > 0 && (
                    <SummaryGroup
                        title={m.desktop_conversation_agents()}
                        summary={agentsSummary(summary.rows)}
                        collapseId="agents"
                    >
                        <Collapsible as="Fragment" defaultOpen>
                            <ComposerBannerList
                                label={m.desktop_conversation_agents()}
                                listRef={summaryMotion.listRef}
                                onAction={() => {}}
                            >
                                {summaryMotion.rows.map(({ item: row, key, phase }) =>
                                    row.kind === 'agent' ? (
                                        <AgentRow key={row.id} run={row.run} now={now} motion={{ key, phase }} />
                                    ) : (
                                        <ThreadRow
                                            key={row.id}
                                            chat={row.chat}
                                            run={row.run}
                                            now={now}
                                            motion={{ key, phase }}
                                        />
                                    )
                                )}
                                {summary.rows.length > recentAgents.length && (
                                    <GridListItem
                                        id="show-all-agents"
                                        plateless="always"
                                        className={listStyles.reveal}
                                        aria-label={agentsToggleLabel}
                                        aria-expanded={allAgents}
                                        textValue={agentsToggleLabel}
                                        onAction={() => setAllAgents(value => !value)}
                                        icon={
                                            <ChevronDown
                                                className={listStyles.chevron}
                                                data-expanded={allAgents || undefined}
                                            />
                                        }
                                    >
                                        <Text
                                            slot="label"
                                            variant="xs"
                                            color="secondary"
                                            className={listStyles.revealLabel}
                                        >
                                            {agentsToggleLabel}
                                        </Text>
                                    </GridListItem>
                                )}
                            </ComposerBannerList>
                        </Collapsible>
                    </SummaryGroup>
                )}
                {summary.background.length > 0 && summary.orchestrator && (
                    <SummaryGroup
                        title={m.desktop_conversation_background_work()}
                        summary={`${summary.background.length} running`}
                        collapseId="backgroundWork"
                    >
                        <BackgroundItems runId={summary.orchestrator.id} items={summary.background} />
                    </SummaryGroup>
                )}
            </SummaryStack>
        );

    return (
        <ComposerBanner bannerBlock="agents" role="group" aria-label={m.desktop_conversation_work_in_progress()}>
            {rows.length > 0 && <AgentsHeader chatId={chat.id} count={rows.length} />}
            {rows.length > 0 && (
                <ComposerBannerRows>
                    {waiting.map(row => (
                        <Row key={row.id} row={row} now={now} />
                    ))}
                    <Collapsible as="Fragment" open={!folded}>
                        <CollapsibleMotionContent>
                            {foldable.map(row => (
                                <Row key={row.id} row={row} now={now} />
                            ))}
                        </CollapsibleMotionContent>
                    </Collapsible>
                </ComposerBannerRows>
            )}
            {background.length > 0 && orchestrator && (
                <>
                    <ComposerBannerHeader
                        expanded={commandsExpanded}
                        onPress={() => setCommandsExpanded(open => !open)}
                        summary={<Text variant="xs" color="secondary">{`${backgroundCount} running`}</Text>}
                    >
                        {m.desktop_conversation_background_work()}
                    </ComposerBannerHeader>
                    <Collapsible as="Fragment" open={commandsExpanded}>
                        <CollapsibleMotionContent>
                            <ComposerBannerRows>
                                <BackgroundItems runId={orchestrator.id} items={background} />
                            </ComposerBannerRows>
                        </CollapsibleMotionContent>
                    </Collapsible>
                </>
            )}
        </ComposerBanner>
    );
}
