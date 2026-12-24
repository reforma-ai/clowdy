import { boundImageContent } from './images';
import {
    COMPACT_TOOL,
    COMPACTION_STATES,
    Gauges,
    isRecord,
    Message,
    QuotaBannerFilter,
    Thought,
    ToolLedger,
    workPlanOf,
} from './mapper-core';
import { compactionFailureMessage, compactionMarkerOf } from './opencode-compaction';
import { NativeWorkPlanTracker } from './work-plan';

import type {
    PromptResponse,
    SessionUpdate,
    ToolCall,
    ToolCallContent,
    ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable';
import type { WorkPlan } from '@clowdy/protocol';
import type { EngineEvent } from '../types';
import type { Json } from './mapper-core';

/** The text of the content a tool call showed: the text blocks, and a diff as the file it changed. */
function shownOf(content: ToolCallContent[] | null | undefined): string | undefined {
    return (
        (content ?? [])
            .map(item => {
                if (item.type === 'content') {
                    return item.content.type === 'text' ? item.content.text : '';
                }

                return item.type === 'diff' ? `Changed ${item.path}` : '';
            })
            .filter(Boolean)
            .join('\n') || undefined
    );
}

/** A sub-agent the agent reported inside this prompt, known by the id of the call that started it. */
interface Child {
    name: string;
    message: Message;
    thought: Thought;
    /** The call that started it ended, and so did it: whatever it still reports is dropped. */
    ended: boolean;
}

/** A sub-agent's brief longer than this is cut: it is a one-line summary of the run, and the whole prompt is in the parent's call. */
const MAX_BRIEF_CHARS = 120;

/**
 * The call whose sub-agent sent an update. Claude's adapter, when the client has not opted in to child sessions, reports a sub-agent's
 * messages and tool calls on the parent's session and stamps each with the id of the `Agent` or `Task` call that started it.
 */
function parentToolUseOf(update: SessionUpdate): string | undefined {
    const claude = (update as { _meta?: Json | null })._meta?.claudeCode;
    const id = isRecord(claude) ? claude.parentToolUseId : undefined;

    return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * A sub-agent's name, brief and prompt, from the input of the call that started it: Claude's `Agent` and `Task` take `subagent_type`, `description` and
 * `prompt`. The prompt is what the parent asked of it, whole; the brief (the first line of it, when the call has no description) is only its name.
 */
function identityOf(input: unknown): { name: string; description?: string; prompt?: string } {
    const field = (key: string) => {
        const value = isRecord(input) ? input[key] : undefined;

        return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
    };
    const prompt = field('prompt');
    const brief = prompt?.split('\n')[0].trim();

    return {
        name: field('name') ?? field('subagent_type') ?? 'Sub-agent',
        description:
            field('description') ??
            (brief && brief.length > MAX_BRIEF_CHARS ? `${brief.slice(0, MAX_BRIEF_CHARS)}…` : brief),
        prompt,
    };
}

/** How the engine's numbers move: cumulative cost the agent reported, and the baseline this prompt started from. */
export interface MapperOptions {
    /** The model confirmed by the session configuration, where the agent exposes it. */
    model?: string;
    /** The tool names the runtime handed this agent, to recognize calls to them under whatever name the agent shows. */
    toolNames: readonly string[];
    /** Child sessions retain provider rows because their daemon-owned row belongs to the parent run. */
    suppressBrowserRows?: boolean;
    /** Child mappers on v1 sub-agent routes keep checklist calls visible instead of dropping parent-scoped plans. */
    suppressPlanRows?: boolean;
    /** Existing run checklist when resuming or continuing across turns so partial native updates preserve state. */
    initialWorkPlan?: WorkPlan;
    /** Reads the live run checklist after a `clowdy plan update` CLI command completes. */
    getWorkPlan?: () => WorkPlan | undefined;
    /** The session's cost in USD before this prompt, or `undefined` when unknown (a resumed session this daemon never measured). */
    costBefore?: number;
    /** Emit the agent's `messageId` on closed messages so fork/edit rewind points can be recorded. */
    fork?: boolean;
    log?: (line: string) => void;
    compactWindow?: (model?: string) => number | undefined;
}

/**
 * Turns the `session/update`s of one prompt into engine events. One mapper per prompt: it tracks the open assistant
 * message, the tool calls, the sub-agents, and the numbers (cumulative cost, rate limits) the updates carry.
 *
 * A sub-agent's updates carry its `agentId` (the id of the call that started it), so the runtime writes them to a child run instead of the
 * parent's stream. Its first update announces it with a `subagent` event, and the end of the call that started it ends it, with that call's
 * result as its report. An agent that does not say which updates are a sub-agent's leaves them in the parent's stream, and its call stays a
 * plain tool call.
 */
export class UpdateMapper {
    /** The session's own message. */
    private message: Message;
    /** The session's own reasoning. A sub-agent's is not shown. */
    private thought = new Thought();
    private tools: ToolLedger;
    private workPlans?: NativeWorkPlanTracker;
    private children = new Map<string, Child>();
    private gauges: Gauges;
    /** The compaction the person asked for failed: how the turn ends, since the prompt itself still answers `end_turn`. */
    private compactionFailed?: EngineEvent;
    private quota = new QuotaBannerFilter();

    constructor(private options: MapperOptions) {
        this.message = new Message(Boolean(options.fork));
        const suppressPlan = options.suppressPlanRows !== false;
        this.workPlans = suppressPlan ? new NativeWorkPlanTracker(options.initialWorkPlan) : undefined;
        this.tools = new ToolLedger(
            options.toolNames,
            [...(options.suppressBrowserRows === false ? [] : ['browser']), ...(suppressPlan ? ['plan_update'] : [])],
            this.workPlans,
            suppressPlan ? options.getWorkPlan : undefined
        );
        this.gauges = new Gauges(options.log, options.compactWindow, options.model);
    }

    /** The session's cumulative cost in USD, as of the latest `usage_update`. */
    get cost(): number | undefined {
        return this.gauges.cost;
    }

    /** The failure the prompt ends with although the agent answered `end_turn`: a compaction asked for by the person that did not happen. */
    get failure(): EngineEvent | undefined {
        return this.compactionFailed;
    }

    /** The text of the session's last assistant message so far: what `done` reports. */
    result(): string | undefined {
        return this.message.result();
    }

    toolInput(id: string): unknown {
        return this.tools.get(id)?.input;
    }

    update(update: SessionUpdate): EngineEvent[] {
        const agentId = this.ownerOf(update);

        if (agentId !== undefined) {
            return this.child(agentId, update);
        }

        switch (update.sessionUpdate) {
            case 'plan': {
                const event = workPlanOf(update.entries);
                this.workPlans?.sync(event.plan);
                return [event];
            }
            case 'plan_update': {
                const event = workPlanOf(update.plan.type === 'items' ? update.plan.entries : [], update.plan.planId);
                this.workPlans?.sync(event.plan);
                return [event];
            }
            case 'plan_removed': {
                const event = workPlanOf([], update.planId);
                this.workPlans?.sync(event.plan);
                return [event];
            }
            case 'agent_message_chunk':
                return update.content.type === 'text'
                    ? this.quota.push(update.content.text, update.messageId ?? undefined, this.message, this.thought)
                    : [];
            case 'agent_thought_chunk':
                return update.content.type === 'text'
                    ? this.thought.append(update.content.text, update.messageId ?? undefined)
                    : [];
            case 'tool_call':
                return [...this.close(), ...this.tool(update)];
            case 'tool_call_update':
                return this.tool(update);
            case 'usage_update':
                return this.gauges.update(update);
            case 'config_option_update':
                this.gauges.setConfigOptions(update.configOptions);
                return [];
            case 'session_info_update':
                return this.compaction(update._meta);
            case 'compaction_update':
                return this.compactionUpdate(update);
            default:
                return [];
        }
    }

    /** A compaction the agent reports via the standard ACP `compaction_update` notification. */
    private compactionUpdate(update: Extract<SessionUpdate, { sessionUpdate: 'compaction_update' }>): EngineEvent[] {
        const id = `compaction-${update.compactionId}`;
        const fresh = !this.tools.has(id);
        const event = this.tools.apply({
            toolCallId: id,
            name: COMPACT_TOOL,
            title: 'Compact conversation',
            status: COMPACTION_STATES[update.status] ?? 'in_progress',
            ...(update.error && { rawOutput: update.error }),
        });

        return event ? [...(fresh ? this.close() : []), event] : [];
    }

    /**
     * OpenCode's report of a compaction, which comes as a `session_info_update`: a `compact` call, so the stream draws it as every agent's compaction, and a
     * failure of the one the person asked for also fails the turn (`failure`), because the line a failed call draws says only "Compaction failed" and the
     * reason is on hover. A compaction OpenCode starts itself (`auto`, `overflow`) that fails leaves the turn to OpenCode, which goes on or stops with its own error.
     */
    private compaction(meta: Json | null | undefined): EngineEvent[] {
        const marker = compactionMarkerOf(meta);

        if (!marker) {
            return [];
        }

        const id = `opencode-compaction-${marker.messageId ?? 'current'}`;
        const fresh = !this.tools.has(id);
        const failed = marker.status === 'failed' && !marker.stopped;
        const event = this.tools.apply({
            toolCallId: id,
            name: COMPACT_TOOL,
            title: 'Compact conversation',
            status: marker.stopped
                ? 'cancelled'
                : { started: 'in_progress', completed: 'completed', failed: 'failed' }[marker.status],
            ...(failed && { rawOutput: marker.error?.message ?? 'OpenCode gave no reason' }),
        });

        if (failed && marker.reason === 'manual') {
            this.compactionFailed = { type: 'error', message: compactionFailureMessage(marker), code: 'unknown' };
        }

        return event ? [...(fresh ? this.close() : []), event] : [];
    }

    /** The prompt ended: closes the open message and reports what the prompt used. */
    stop(response: PromptResponse): EngineEvent[] {
        return [
            ...this.quota.flush(this.message, this.thought),
            ...this.close(),
            ...this.gauges.usage(response.usage, this.options.costBefore),
        ];
    }

    /** Ends the open assistant message and the open thought of the session, or of the sub-agent `agentId`, if there is one. */
    close(agentId?: string): EngineEvent[] {
        const thought = agentId === undefined ? this.thought : this.children.get(agentId)?.thought;
        const flushed = agentId === undefined ? this.quota.flush(this.message, this.thought) : [];

        return [...flushed, ...(thought?.close(agentId) ?? []), ...this.messageOf(agentId).close(agentId)];
    }

    /**
     * The sub-agent an update belongs to: the call Claude's adapter stamped on it, else the sub-agent that made the tool call it updates, since a
     * later update of a call can come without the stamp (a progress beat after the sub-agent finished).
     */
    private ownerOf(update: SessionUpdate): string | undefined {
        const isTool = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update';
        const stamped = parentToolUseOf(update);

        // A call is never its own sub-agent's.
        if (stamped !== undefined && !(isTool && stamped === update.toolCallId)) {
            return stamped;
        }

        return isTool ? this.tools.get(update.toolCallId)?.agentId : undefined;
    }

    /** An update of a sub-agent: its first one announces it, then its messages and tool calls go to its own stream. */
    private child(agentId: string, update: SessionUpdate): EngineEvent[] {
        const events: EngineEvent[] = [];
        let child = this.children.get(agentId);

        if (!child) {
            const call = this.tools.get(agentId);

            // A sub-agent first heard of after the call that started it ended has nothing left to show.
            if (call && call.state !== 'running') {
                return this.drop(agentId, update);
            }

            const { name, description, prompt } = identityOf(call?.input);

            child = { name, message: new Message(), thought: new Thought(), ended: false };
            this.children.set(agentId, child);
            events.push({
                type: 'subagent',
                agentId,
                parentToolCallId: agentId,
                name,
                ...(description !== undefined && { description }),
                ...(prompt !== undefined && { prompt }),
                state: 'running',
            });
        }

        if (child.ended) {
            return this.drop(agentId, update);
        }

        switch (update.sessionUpdate) {
            case 'agent_message_chunk':
                if (update.content.type === 'text') {
                    events.push(
                        ...child.thought.close(agentId),
                        ...child.message.append(update.content.text, update.messageId ?? undefined, agentId)
                    );
                }

                break;
            case 'agent_thought_chunk':
                if (update.content.type === 'text') {
                    events.push(...child.thought.append(update.content.text, update.messageId ?? undefined, agentId));
                }

                break;
            case 'tool_call':
                events.push(...this.close(agentId), ...this.tool(update, agentId));
                break;
            case 'tool_call_update':
                events.push(...this.tool(update, agentId));
                break;
            default:
                // Its plans are not shown; the window and the cost are the session's.
                break;
        }

        return events;
    }

    /**
     * Drops an update of a sub-agent whose call already ended. A call it makes then stays known as its, so a later update of that call without
     * the stamp is dropped too instead of landing in the session's stream.
     */
    private drop(agentId: string, update: SessionUpdate): EngineEvent[] {
        if (
            (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
            !this.tools.has(update.toolCallId)
        ) {
            this.tools.set(update.toolCallId, { name: '', input: undefined, state: 'running', agentId });
        }

        return [];
    }

    private messageOf(agentId: string | undefined): Message {
        return (agentId === undefined ? undefined : this.children.get(agentId)?.message) ?? this.message;
    }

    /** A tool call of the session, or of the sub-agent `agentId`. */
    private tool(update: ToolCall | ToolCallUpdate, agentId?: string): EngineEvent[] {
        const images = update.content == null ? undefined : boundImageContent(update.content);
        const events = this.tools.applyEvents(
            {
                ...update,
                shown: shownOf(update.content),
                ...(images &&
                    (images.images.length > 0 || images.imageError || this.tools.get(update.toolCallId)?.hadImages) && {
                        images: images.images,
                        imageError: images.imageError ?? null,
                    }),
            },
            agentId
        );

        return [...events, ...this.settle(update.toolCallId)];
    }

    /** The call that started a sub-agent ended, and so did the sub-agent: the call's result is its report. */
    private settle(id: string): EngineEvent[] {
        const call = this.tools.get(id);
        const child = this.children.get(id);

        if (!call || !child || child.ended || call.state === 'running') {
            return [];
        }

        const summary = call.state === 'error' ? call.error : call.output;
        const events = this.close(id);

        child.ended = true;
        events.push({
            type: 'subagent',
            agentId: id,
            parentToolCallId: id,
            name: child.name,
            state: call.state,
            ...(summary !== undefined && { summary }),
        });

        return events;
    }
}
