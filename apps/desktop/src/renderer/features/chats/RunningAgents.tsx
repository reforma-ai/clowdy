import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import { Robot2, Terminal } from '@clowdy/icons/14';
import { shownRunStatus } from '@clowdy/protocol';
import { use, useState } from 'react';

import { formatDuration } from '../../shared';
import { useNow } from '../../shared/useNow';
import { useProjectState, useProjectUi, useRootStore, useRunStream } from '../../stores';
import { ChatIcon } from '../agents/ChatIcon';
import { openChat } from './archiveChat';
import { ComposerBanner, ComposerBannerHeader, ComposerBannerRows, ComposerBannerStatus } from './ComposerBanner';
import { perform } from './commands';
import {
    agentRowLabel,
    backgroundItemText,
    canStopAlone,
    drawnRows,
    type StripRow,
    type ThreadAtWork,
    workInProgress,
} from './runningAgentRows';
import { SummaryGroup, SummaryStack } from './SummaryRow';
import { ComposerBannerVariantContext, useCloseSummary } from './summaryContext';
import { useStopRun } from './useStopRun';

import type { BackgroundItem, Chat, ChatId, Run, RunId } from '@clowdy/protocol';

function elapsedSince(startedAt: number | undefined, now: number): string | undefined {
    if (startedAt === undefined || !Number.isFinite(startedAt) || startedAt > now) return undefined;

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

function AgentRow({ run, now }: { run: Run; now: number }) {
    const ui = useProjectUi();
    const closeSummary = useCloseSummary();
    const calls = useToolCalls(run.origin === 'native' ? run.id : undefined);
    const { stop, isStopping } = useStopRun(run);
    const waiting = shownRunStatus(run) === 'waiting_user';
    const metrics: string[] = [];

    // Native runs are created for one invocation, so their first start is also the current start.
    const elapsed = elapsedSince(run.origin === 'native' ? run.startedAt : run.activeSince, now);
    if (elapsed) metrics.push(elapsed);
    if (calls) metrics.push(callsText(calls));
    const detail = waiting ? 'Waiting for you' : undefined;
    const progress = metrics.join(', ');
    const name = agentRowLabel(run);
    const stoppable = canStopAlone(run);

    return (
        <ComposerBannerStatus
            icon={<Robot2 />}
            detail={detail}
            progress={progress}
            action={stoppable ? 'Stop' : undefined}
            onAction={stoppable ? stop : undefined}
            isActionPending={isStopping}
            onPress={() => {
                ui.openRun(run.id);
                closeSummary();
            }}
            pressLabel={`Open ${name}${detail ? `. ${detail}` : ''}${progress ? `. ${progress}` : ''}`}
        >
            {name}
        </ComposerBannerStatus>
    );
}

function threadStatus(run: Run): string | undefined {
    switch (shownRunStatus(run)) {
        case 'waiting_user':
            return 'Waiting for you';
        case 'waiting_background':
            return 'Waiting for background work';
        case 'queued':
            return 'Waiting for a free slot';
        case 'blocked':
            return run.statusReason ? `Blocked: ${run.statusReason}` : 'Blocked';
        default:
            return undefined;
    }
}

function ThreadRow({ chat, run, now }: ThreadAtWork & { now: number }) {
    const closeSummary = useCloseSummary();
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const detail = threadStatus(run);
    const calls = useToolCalls(run.id);
    const { stop, isStopping } = useStopRun(run);
    const progress = [elapsedSince(run.activeSince, now), calls === undefined ? undefined : `${callsText(calls)} total`]
        .filter(Boolean)
        .join(', ');

    return (
        <ComposerBannerStatus
            // The thread's own mark, the provider's, as the chat list draws it; the strip says its state in words.
            icon={<ChatIcon chat={chat} run={run} showStatus={false} />}
            progress={progress}
            detail={detail}
            action="Stop"
            onAction={stop}
            isActionPending={isStopping}
            onPress={() => {
                void openChat(root, project, ui, chat.id);
                closeSummary();
            }}
            pressLabel={`Open ${chat.title}${detail ? `. ${detail}` : ''}${progress ? `. ${progress}` : ''}`}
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
                    {count} running
                </Text>
            }
        >
            Agents
        </ComposerBannerHeader>
    );
}

/**
 * A background command or task. Stop is offered only when the agent can cancel the item alone; it leaves the run and other work going.
 */
function BackgroundItemRow({ runId, item }: { runId: RunId; item: BackgroundItem }) {
    const root = useRootStore();
    const title = backgroundItemText(item);
    const stoppable = item.kind !== 'subagent' && item.canStopAlone === true;

    return (
        <ComposerBannerStatus
            icon={<Terminal />}
            action={stoppable ? 'Stop' : undefined}
            actionLabel={stoppable ? `Stop ${title.charAt(0).toLowerCase()}${title.slice(1)}` : undefined}
            onAction={
                stoppable ? () => void perform(root, { type: 'run.stopBackground', runId, itemId: item.id }) : undefined
            }
        >
            <Shimmer duration={1}>{title}</Shimmer>
        </ComposerBannerStatus>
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
    const { rows, orchestrator, background } = workInProgress(project, chat);
    const folded = ui.agentsFolded(chat.id) && rows.length > 0;
    // A fold hides what goes on, not what waits for the person.
    const drawn = drawnRows(rows, folded);

    if (rows.length === 0 && background.length === 0) return null;

    const backgroundCount = new Set(background.map(item => item.id)).size;

    // In the summary popover the work is two groups of the summary's own format, with their rows listed: the folds are the plate's above the message box.
    if (use(ComposerBannerVariantContext) === 'popover')
        return (
            <SummaryStack label="Work in progress">
                {rows.length > 0 && (
                    <SummaryGroup title="Agents" summary={`${rows.length} running`}>
                        <ComposerBannerRows>
                            {rows.map(row => (
                                <Row key={row.id} row={row} now={now} />
                            ))}
                        </ComposerBannerRows>
                    </SummaryGroup>
                )}
                {background.length > 0 && orchestrator && (
                    <SummaryGroup title="Background work" summary={`${backgroundCount} running`}>
                        <ComposerBannerRows>
                            {background.map(item => (
                                <BackgroundItemRow key={item.id} runId={orchestrator.id} item={item} />
                            ))}
                        </ComposerBannerRows>
                    </SummaryGroup>
                )}
            </SummaryStack>
        );

    return (
        <ComposerBanner role="group" aria-label="Work in progress">
            {rows.length > 0 && <AgentsHeader chatId={chat.id} count={rows.length} />}
            {drawn.length > 0 && (
                <ComposerBannerRows>
                    {drawn.map(row => (
                        <Row key={row.id} row={row} now={now} />
                    ))}
                </ComposerBannerRows>
            )}
            {background.length > 0 && orchestrator && (
                <>
                    <ComposerBannerHeader
                        expanded={commandsExpanded}
                        onPress={() => setCommandsExpanded(open => !open)}
                        summary={<Text variant="xs" color="secondary">{`${backgroundCount} running`}</Text>}
                    >
                        Background work
                    </ComposerBannerHeader>
                    {commandsExpanded && (
                        <ComposerBannerRows>
                            {background.map(item => (
                                <BackgroundItemRow key={item.id} runId={orchestrator.id} item={item} />
                            ))}
                        </ComposerBannerRows>
                    )}
                </>
            )}
        </ComposerBanner>
    );
}
