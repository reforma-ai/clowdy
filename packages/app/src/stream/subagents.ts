import * as m from '@clowdy/i18n/messages';
import { basename } from '@clowdy/lib';
import { isTerminalRunStatus, STOPPED_TOOL } from '@clowdy/protocol';

import { COMPACT_TOOL } from './compaction';
import { shellActivity, shellActivityLabel } from './shellActivity';
import { describeTool, isRecord } from './toolView';

import type { Chat, Run, StreamItem, StreamItemBody, ThreadOutcome } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** The tools agents start their own sub-agents with: Claude's `Agent` (once `Task`), Codex's `spawnAgent`, Antigravity's `invoke_subagent`, and the common `spawn_subagent`. */
const SUBAGENT_TOOLS = new Set(['Agent', 'Task', 'spawnAgent', 'spawn_subagent', 'invoke_subagent']);

export const isSubagentTool = (name: string): boolean => SUBAGENT_TOOLS.has(name);

/** What people call an agent type whose id says it badly. */
const LABELS: Record<string, string> = { 'general-purpose': 'General' };

/** The verb a running agent of a known type gets instead of `Running <Label>`. */
const LIVE_VERBS: Record<string, () => string> = {
    explore: m.desktop_agent_exploring,
    plan: m.desktop_agent_planning,
    verify: m.desktop_agent_verifying,
};

/** How the card names a sub-agent: its type (Claude's `subagent_type`, `Explore`) or name, capitalized; nothing when the call names none. */
export function subagentLabel(name: string | undefined): string | undefined {
    const id = name?.trim();

    if (!id) return undefined;

    return LABELS[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** What a sub-agent was asked to do: the one line its agent gave it (`Run.summary`), on a single line; nothing when it gave none. */
export function agentPurpose(run: Pick<Run, 'summary'>): string | undefined {
    const purpose = run.summary.replace(/\s+/g, ' ').trim();

    return purpose === '' ? undefined : purpose;
}

/** The first of `keys` that holds a non-blank string, trimmed. */
function firstTrimmed(value: unknown, keys: readonly string[]): string | undefined {
    if (!isRecord(value)) return undefined;

    for (const key of keys) {
        const found = value[key];

        if (typeof found === 'string') {
            const trimmed = found.trim();
            if (trimmed !== '') return trimmed;
        }
    }

    return undefined;
}

/** The agent type or role a sub-agent call asks for, from its input: Claude's `subagent_type` or `name`, Codex's `agent_type`, Antigravity's `Role` or `TypeName`. */
export function subagentName(input: unknown): string | undefined {
    return firstTrimmed(input, ['name', 'subagent_type', 'agent_type', 'agentType', 'Role', 'TypeName']);
}

/** The label as a name: `General` is `General agent`, and a label that already says agent stays as it is. */
const asAgent = (label: string): string => (/agent$/i.test(label) ? label : m.desktop_agent_named({ name: label }));

/** The name of a sub-agent that was given no purpose: a verb while it works, then its type as a name (`Explore agent`, `General agent`, as the banner, the header and the list say it). */
export function subagentTitle(label: string | undefined, live: boolean): string {
    if (!live) return label ? asAgent(label) : m.desktop_settings_extra_agent();

    if (!label) return m.desktop_agent_running();

    const type = label.toLowerCase();
    return Object.hasOwn(LIVE_VERBS, type)
        ? LIVE_VERBS[type]()
        : m.desktop_agent_running_named({ agent: asAgent(label) });
}

/** One tool call as a line of activity: `Reading form.tsx`, `Searching useBookingPrice`, `Running bun test`, `Using Task get`. */
export function toolActivity(name: string, input: unknown): string {
    if (name === COMPACT_TOOL) return m.desktop_compacting_context();

    const card = describeTool(name, input);
    const shell = card.icon === 'terminal' ? shellActivity(name, input) : undefined;
    if (shell) {
        const label = shellActivityLabel(shell, card.verb);
        const target = shell.actions.length === 1 ? shell.actions[0].target : undefined;
        return target ? m.desktop_tool_activity_target({ activity: label, target }) : label;
    }
    const ofFile = card.icon === 'read' || card.icon === 'file' || card.icon === 'edit';
    const target = card.target && ofFile ? basename(card.target) : card.target;

    if (card.icon === 'terminal')
        return target ? m.desktop_tool_running_target({ target }) : m.desktop_tool_running_a_command();

    if (card.icon === 'tool' || (card.icon === 'mcp' && card.verb.startsWith('MCP '))) {
        return m.desktop_tool_using_name({ tool: card.verb });
    }

    if (!target) return card.verb;

    const { verb } = describeTool(name, input, undefined, undefined, 'activity');
    return m.desktop_tool_activity_target({ activity: verb, target });
}

/**
 * What a working agent is doing, from the latest item of its stream: the tool it calls, `Finishing reply` while it writes, `Thinking…`
 * between a message and its next step, `Waiting for you` on a question. Nothing before it has done anything of its own.
 */
export function activityOf(body: StreamItemBody | undefined): string | undefined {
    switch (body?.kind) {
        case 'tool':
            return toolActivity(body.name, body.input);
        case 'assistant':
            return body.done ? m.desktop_conversation_thinking() : m.desktop_agent_finishing_reply();
        case 'question':
            return body.answer === undefined ? m.desktop_status_waiting_for_you() : undefined;
        default:
            return undefined;
    }
}

/** The latest item of a stream that says what its agent is doing: notes and errors are about it, not by it, and its thoughts are left out (the card says the operation, not the musing). */
export function latestActivity(items: readonly StreamItem[]): string | undefined {
    for (let index = items.length - 1; index >= 0; index--) {
        const { body } = items[index];

        if (body.kind === 'tool' || body.kind === 'assistant' || body.kind === 'question' || body.kind === 'user')
            return activityOf(body);
    }

    return undefined;
}

/** The line under a working sub-agent's name: what it does now, `Starting…` before its first step. */
export function agentActivityLine(activity?: string): string {
    return activity ?? m.desktop_agent_starting();
}

/**
 * A linked child's nonterminal state remains live even if its parent call or run has ended. Terminal failures and cancellations come from the child;
 * an error on the call still reports a failed or stopped call. Without a child, the call and parent are the only evidence available.
 */
export function agentOutcome(
    call: Pick<ToolBody, 'state' | 'error'>,
    child: Pick<Run, 'status'> | undefined,
    active: boolean
): ThreadOutcome | undefined {
    const status = child?.status;

    if (status === 'failed') return 'failed';
    if (status === 'cancelled' || status === 'interrupted') return 'interrupted';
    if (call.state === 'error') return call.error === STOPPED_TOOL ? 'interrupted' : 'failed';
    if (status && !isTerminalRunStatus(status)) return undefined;
    if (status === 'succeeded' || call.state === 'done') return 'finished';

    return active ? undefined : 'interrupted';
}

/** What a sub-agent that stopped reports: the child's last words when it finished (or the call's output when no child run exists), why it failed when it did; an interrupted one says nothing more than the title does. */
export function agentReport(
    outcome: ThreadOutcome | undefined,
    call: Pick<ToolBody, 'error' | 'output'>,
    child: Pick<Run, 'result' | 'error'> | undefined
): string | undefined {
    const text =
        outcome === 'finished'
            ? child
                ? child.result
                : typeof call.output === 'string'
                  ? call.output
                  : undefined
            : outcome === 'failed'
              ? [child?.error, call.error].find(reason => reason?.trim())
              : undefined;

    return text?.trim() || undefined;
}

/** The native child a sub-agent call started: the run of the project that names the call as its `parentToolCallId`. */
export function childOfCall(runs: Iterable<Run>, toolCallId: string, parentRunId?: string): Run | undefined {
    let found: Run | undefined;

    for (const run of runs) {
        // Tool call ids are the agent's own, unique in practice; the newest run wins should two ever share one.
        if (
            run.parentToolCallId === toolCallId &&
            (!parentRunId || run.parentRunId === parentRunId) &&
            (!found || run.createdAt >= found.createdAt)
        )
            found = run;
    }

    return found;
}

/** What a sub-agent call asked of the sub-agent: Claude's `prompt` (which the synthetic call of ACP v2 carries too), Codex's `message`, or Antigravity's `Prompt`. */
export function callPrompt(input: unknown): string | undefined {
    return firstTrimmed(input, ['prompt', 'message', 'Prompt']);
}

/** Whether a stream begins with what its parent asked of it: the first message of a thread, which is also the first item of a native sub-agent's stream. */
export function beginsWithPrompt(items: readonly StreamItem[]): boolean {
    const body = items[0]?.body;

    return body?.kind === 'user' && body.from?.kind === 'thread';
}

/** What a native sub-agent's parent asked of it, from the call that started it in the parent's stream (`Run.parentToolCallId`): nothing when the call is not there or has no prompt. */
export function parentPrompt(
    run: Pick<Run, 'parentToolCallId'>,
    parentItems: readonly StreamItem[]
): string | undefined {
    if (!run.parentToolCallId) return undefined;

    const call = parentItems.find(item => item.body.kind === 'tool' && item.body.toolCallId === run.parentToolCallId);

    return call?.body.kind === 'tool' ? callPrompt(call.body.input) : undefined;
}

/**
 * The first message of a native sub-agent's page when its stream has none (one stored before the daemon wrote it): what its parent asked, from the chat that runs it, in the
 * shape the daemon writes it. It is drawn, never stored.
 */
export function promptItem(
    run: Pick<Run, 'id' | 'startedAt' | 'createdAt'>,
    text: string,
    chat: Pick<Chat, 'id' | 'title'>
): StreamItem {
    return {
        id: `${run.id}-prompt`,
        runId: run.id,
        seq: 0,
        at: run.startedAt ?? run.createdAt,
        body: { kind: 'user', text, from: { kind: 'thread', chatId: chat.id, title: chat.title } },
    };
}
