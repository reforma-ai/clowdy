import { createHash } from 'node:crypto';
import { STOPPED_TOOL } from '@clowdy/protocol';

import { couldBeQuotaBannerPrefix, parseQuotaBanner } from './failure';
import {
    isSingleClowdyPlanCommand,
    type NativeWorkPlanTracker,
    normalizeWorkPlan,
    type RawWorkPlanStep,
} from './work-plan';

import type { CacheUsage, ToolImageData, WorkPlan } from '@clowdy/protocol';
import type { EngineEvent } from '../types';

/*
 * What the update mappers of both protocols build their events from: tool names and states, tool results, the assistant message as it streams, and
 * the numbers an agent reports (context window, cost, rate limits). The mappers read their own protocol's update shapes (`mapper.ts` for ACP v1,
 * `mapper-v2.ts` for v2) and hand these classes what they found.
 */

/** A tool result longer than this is cut: the stream is for reading, and the agent's transcript keeps the rest. */
const MAX_OUTPUT_CHARS = 20_000;

export type ToolEvent = Extract<EngineEvent, { type: 'tool' }>;
export type Json = { [key: string]: unknown };

/** `null` clears a field, an omitted one leaves it, a value replaces it: how an update of ACP v2 patches what an earlier one said. */
export const patched = <T>(old: T | undefined, next: T | null | undefined): T | undefined =>
    next === undefined ? old : (next ?? undefined);

export const isRecord = (value: unknown): value is Json =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function clip(text: string): string {
    if (text.length <= MAX_OUTPUT_CHARS + 64 && /\n\[cut: \d+ more characters\]$/.test(text)) return text;
    return text.length > MAX_OUTPUT_CHARS
        ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[cut: ${text.length - MAX_OUTPUT_CHARS} more characters]`
        : text;
}

/** Bound provider-defined raw output before retaining or serializing it. Large JSON-looking strings are
 * omitted rather than leaking a partial encoded image; small JSON strings are parsed and image blocks redacted.
 * Ordinary text keeps the existing clipped-output behavior. The node, depth and character budgets also
 * bound structured results with many small values, while leaving small timing objects intact. */
export function boundedRawOutput(input: unknown): unknown {
    let nodes = 0;
    let remaining = MAX_OUTPUT_CHARS;
    const seen = new WeakSet<object>();
    const visit = (value: unknown, depth: number, parseString: boolean): unknown => {
        if (++nodes > 512 || depth > 10 || remaining <= 0) return '[result cut]';
        if (typeof value === 'string') {
            const trimmed = value.trimStart();
            if (/^(?:data:image\/|iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/.test(trimmed) && trimmed.length > 128) {
                return '[image data omitted]';
            }
            if (value.length <= MAX_OUTPUT_CHARS + 64 && /\n\[cut: \d+ more characters\]$/.test(value)) {
                remaining -= Math.min(value.length, remaining);
                return value;
            }
            if (parseString && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
                if (value.length > MAX_OUTPUT_CHARS) return '[large structured result omitted]';
                try {
                    const parsed: unknown = JSON.parse(value);
                    const queue: unknown[] = [parsed];
                    let visited = 0;
                    let needsRedaction = false;
                    while (queue.length > 0 && visited++ < 512) {
                        const item = queue.pop();
                        if (
                            typeof item === 'string' &&
                            (item.trimStart().startsWith('{') || item.trimStart().startsWith('['))
                        ) {
                            try {
                                queue.push(JSON.parse(item));
                            } catch {
                                /* Ordinary text */
                            }
                            continue;
                        }
                        if (!item || typeof item !== 'object') continue;
                        if (isRecord(item) && item.type === 'image') {
                            needsRedaction = true;
                            break;
                        }
                        for (const child of Object.values(item)) queue.push(child);
                    }
                    if (needsRedaction || queue.length > 0) return JSON.stringify(visit(parsed, depth + 1, false));
                } catch {
                    // Not JSON: it is ordinary tool text.
                }
            }
            const available = Math.max(0, remaining);
            remaining -= Math.min(value.length, available);
            if (value.length > available)
                return `${value.slice(0, available)}\n[cut: ${value.length - available} more characters]`;
            return value;
        }
        if (!value || typeof value !== 'object') return value;
        if (seen.has(value)) return '[circular result]';
        seen.add(value);
        if (Array.isArray(value)) {
            const result: unknown[] = [];
            for (const item of value) {
                if (nodes >= 512 || remaining <= 0) {
                    result.push('[result cut]');
                    break;
                }
                result.push(visit(item, depth + 1, true));
            }
            return result;
        }
        const obj = value as Record<string, unknown>;
        const result: Record<string, unknown> = Object.create(null);
        for (const key in obj) {
            if (!Object.hasOwn(obj, key)) continue;
            if (nodes >= 512 || remaining <= 0) {
                result['[result cut]'] = true;
                break;
            }
            const safeKey = key.slice(0, Math.min(256, remaining));
            remaining -= safeKey.length;
            result[safeKey] =
                obj.type === 'image' && key === 'data' ? '[image data omitted]' : visit(obj[key], depth + 1, true);
        }
        return result;
    };
    return visit(input, 0, true);
}

/** What a tool kind is called when the agent gives the call no name of its own. These are the names the stream view recognizes. */
const KIND_NAMES: Record<string, string> = {
    read: 'Read',
    edit: 'Edit',
    delete: 'Delete',
    move: 'Move',
    search: 'Grep',
    execute: 'Bash',
    think: 'Think',
    fetch: 'WebFetch',
    switch_mode: 'SwitchMode',
    other: '',
};

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether `text` is the name an agent shows for the runtime's tool `tool`, and nothing more: `mcp__clowdy__task_list`, `mcp.clowdy.browser`, `clowdy/task_list`, `Tool: clowdy.task_list`, with its arguments in brackets after it at most.
 * A shell command that has `clowdy` in a path and the tool's word in another is not that tool, and a call must not take its name.
 */
export function namesRuntimeTool(text: string, tool: string): boolean {
    return new RegExp(
        `^(?:[a-z]+:\\s*)?(?:mcp(?:__|[./:]))?clowdy(?:__|[/.:]\\s*)${escape(tool)}(?:\\s*[({\\[][\\s\\S]*)?$`,
        'i'
    ).test(text.trim());
}

/** The name every agent's compaction call gets, so the stream draws it as one line whatever agent ran it: Claude's adapter already calls it this. */
export const COMPACT_TOOL = 'compact';

/** The state of a tool call for each state a compaction update reports; unknown future states stay in progress. */
export const COMPACTION_STATES: Record<string, string> = {
    in_progress: 'in_progress',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'cancelled',
};

/** The title Claude's and Codex's adapters both give the call that compacts the conversation (a `think` call; Codex names it no other way). */
const COMPACT_TITLE = 'Compact conversation';

/** The text a tool result holds, from the raw output the agent attached or the text of the content it showed (`shown`). */
function outputOf(rawOutput: unknown, shown: string | undefined): string | undefined {
    if (typeof rawOutput === 'string' && rawOutput) {
        return rawOutput;
    }

    if (shown) {
        return shown;
    }

    if (isRecord(rawOutput)) {
        const named = ['output', 'stdout', 'text', 'content', 'result']
            .map(key => rawOutput[key])
            .find((value): value is string => typeof value === 'string' && value !== '');

        return named ?? JSON.stringify(rawOutput);
    }

    // An array of blocks (a result with an image and no words) is JSON too. `boundedRawOutput` builds its objects with no prototype, and `String()` of
    // an array calls `toString` on each of them, which they lack: the run died with "No default value".
    if (typeof rawOutput === 'object' && rawOutput !== null) {
        return JSON.stringify(rawOutput);
    }

    return rawOutput === undefined || rawOutput === null ? undefined : String(rawOutput);
}

/** What a tool call update says, in the terms of either protocol: the mappers read their update into this. */
export interface ToolFacts {
    toolCallId: string;
    name?: string | null;
    title?: string | null;
    kind?: string | null;
    status?: string | null;
    rawInput?: unknown;
    rawOutput?: unknown;
    /** The text of the content the call showed (a diff as the file it changed). */
    shown?: string;
    images?: ToolImageData[];
    imageError?: string | null;
    _meta?: Json | null;
}

export interface Tool {
    name: string;
    input: unknown;
    state: ToolEvent['state'];
    output?: string;
    error?: string;
    images?: ToolImageData[];
    hadImages?: boolean;
    imageError?: string;
    /** The sub-agent that made the call, when it was not the session's own. */
    agentId?: string;
    /** What was last sent, to skip updates that change nothing. */
    sent?: string;
}

/** The tool calls of one prompt, by id. */
export class ToolLedger {
    private tools = new Map<string, Tool>();
    private suppressed = new Set<string>();
    private imageCache = new Map<string, number>();
    private imageCacheSize = 0;

    /** `toolNames`: the tools the runtime handed this agent, to recognize calls to them under whatever name the agent shows. */
    constructor(
        private toolNames: readonly string[],
        private suppressedToolNames: readonly string[] = [],
        private workPlans?: NativeWorkPlanTracker,
        private getWorkPlan?: () => WorkPlan | undefined
    ) {}

    get(id: string): Tool | undefined {
        return this.tools.get(id);
    }

    has(id: string): boolean {
        return this.tools.has(id);
    }

    /** Forget cached bytes once the stream writer has persisted them. */
    evictImages(id: string): void {
        const tool = this.tools.get(id);
        if (tool) tool.images = undefined;
        this.imageCacheSize -= this.imageCache.get(id) ?? 0;
        this.imageCache.delete(id);
    }

    set(id: string, tool: Tool): void {
        this.tools.set(id, tool);
    }

    /** The name the runtime knows a tool call by: its own tool's bare name, else the agent's name for it, else its kind. */
    private nameOf(update: ToolFacts, previous?: string): string {
        const claude = (update._meta?.claudeCode as { toolName?: unknown } | undefined)?.toolName;
        const input = isRecord(update.rawInput) ? update.rawInput : undefined;
        const server =
            typeof input?.server === 'string'
                ? input.server
                : typeof input?.ServerName === 'string'
                  ? input.ServerName
                  : undefined;
        const mcpTool =
            typeof input?.tool === 'string'
                ? input.tool
                : typeof input?.ToolName === 'string'
                  ? input.ToolName
                  : undefined;
        if (server && mcpTool) {
            if (server === 'clowdy' && this.toolNames.includes(mcpTool)) return mcpTool;
            return `mcp__${server}__${mcpTool}`;
        }
        const candidates = [
            typeof claude === 'string' ? claude : undefined,
            update.name ?? undefined,
            update.title ?? undefined,
        ].filter((value): value is string => Boolean(value));

        // The runtime's own tools reach the agent as an MCP server called `clowdy`; agents show them as `mcp__clowdy__task_list`,
        // `clowdy/task_list`, `Tool: clowdy.task_list` and so on.
        for (const tool of this.toolNames) {
            // `mcp__clowdy__task_list` has the name behind a double underscore; `my_task_list` is another tool.
            if (candidates.some(text => text === tool || namesRuntimeTool(text, tool))) {
                return tool;
            }
        }

        // A compaction is a `think` call by its title (Codex) or by Claude's tool name; a later update that names nothing of its own keeps the name.
        if (
            claude === COMPACT_TOOL ||
            (update.title === COMPACT_TITLE && (!update.kind || update.kind === 'think')) ||
            (previous === COMPACT_TOOL && !claude && !update.name)
        ) {
            return COMPACT_TOOL;
        }

        const kind = update.kind ? (KIND_NAMES[update.kind] ?? '') : '';

        return (typeof claude === 'string' && claude) || update.name || kind || previous || update.title || 'Tool';
    }

    /**
     * Takes one update of a tool call of the session, or of the sub-agent `agentId`. Gives back the event that says how the call stands now, or
     * nothing when the update changes nothing of what was last said.
     */
    apply(update: ToolFacts, agentId?: string): ToolEvent | undefined {
        const events = this.applyEvents(update, agentId);
        return events.find((event): event is ToolEvent => event.type === 'tool');
    }

    /** Takes one update of a tool call and returns any `work_plan` and `tool` events it produced. */
    applyEvents(update: ToolFacts, agentId?: string): EngineEvent[] {
        const id = update.toolCallId;
        const known = this.tools.get(id);
        const tool: Tool = known ?? {
            name: '',
            input: undefined,
            state: 'running',
            ...(agentId !== undefined && { agentId }),
        };

        if (!this.suppressed.has(id)) tool.name = this.nameOf(update, known?.name);

        if (update.rawInput !== undefined && update.rawInput !== null) {
            tool.input = update.rawInput;
        } else if (tool.input === undefined && update.title) {
            tool.input = { title: update.title };
        }

        if (update.images !== undefined) {
            tool.images = update.images;
            tool.hadImages = update.images.length > 0;
            tool.imageError = update.imageError ?? undefined;
        } else if (update.imageError !== undefined) {
            tool.imageError = update.imageError ?? undefined;
        }

        if (update.status === 'completed' || update.status === 'failed') {
            const text = outputOf(boundedRawOutput(update.rawOutput), update.shown);

            tool.state = update.status === 'failed' ? 'error' : 'done';

            if (update.status === 'failed') {
                tool.error = clip(text ?? 'The tool failed');
            } else if (text !== undefined) {
                tool.output = clip(text);
            }
        } else if (update.status === 'cancelled') {
            // A call the agent cancelled was stopped, not failed: the app reads this text as such.
            tool.state = 'error';
            tool.error = STOPPED_TOOL;
        } else if (update.status === 'pending' || update.status === 'in_progress' || update.status === 'paused') {
            tool.state = 'running';
        }

        this.tools.set(id, tool);

        // The outer tool owns its own row only when its lifecycle is wired. Keep the ledger entry for updates and approvals.
        const claude = (update._meta?.claudeCode as { toolName?: unknown } | undefined)?.toolName;
        const candidates = [update.name, update.title, typeof claude === 'string' ? claude : undefined];
        const input = isRecord(update.rawInput) ? update.rawInput : undefined;
        const server =
            typeof input?.server === 'string'
                ? input.server
                : typeof input?.ServerName === 'string'
                  ? input.ServerName
                  : undefined;
        const mcpTool =
            typeof input?.tool === 'string'
                ? input.tool
                : typeof input?.ToolName === 'string'
                  ? input.ToolName
                  : undefined;
        // When a provider identifies the server explicitly, do not trust an inconsistent title to override it.
        const qualified =
            server !== undefined
                ? server === 'clowdy' && mcpTool === tool.name
                : candidates.some(value => typeof value === 'string' && namesRuntimeTool(value, tool.name));
        const suppressPlanCli =
            agentId === undefined &&
            !tool.sent &&
            this.suppressedToolNames.includes('plan_update') &&
            (tool.name === 'Bash' || update.kind === 'execute' || !update.kind) &&
            isSingleClowdyPlanCommand(shellCommandText(tool.input) ?? '');
        const suppressBarePlan =
            agentId === undefined &&
            !tool.sent &&
            tool.name === 'plan_update' &&
            this.toolNames.includes('plan_update') &&
            this.suppressedToolNames.includes('plan_update');
        if (
            suppressPlanCli ||
            suppressBarePlan ||
            (agentId === undefined &&
                !tool.sent &&
                qualified &&
                this.toolNames.includes(tool.name) &&
                this.suppressedToolNames.includes(tool.name))
        )
            this.suppressed.add(id);

        const planEvents =
            agentId === undefined && this.workPlans
                ? (() => {
                      if (tool.name === 'plan_update' && tool.state === 'done' && isRecord(tool.input)) {
                          const raw = tool.input;
                          const payload =
                              server !== undefined && mcpTool === 'plan_update' && isRecord(raw.arguments)
                                  ? raw.arguments
                                  : raw;
                          if (Array.isArray(payload.steps)) {
                              const explanation =
                                  typeof payload.explanation === 'string' ? payload.explanation : undefined;
                              this.workPlans.sync(
                                  normalizeWorkPlan(payload.steps as RawWorkPlanStep[], { explanation })
                              );
                          }
                          return [];
                      }
                      if (
                          tool.state === 'done' &&
                          this.getWorkPlan &&
                          (tool.name === 'Bash' || update.kind === 'execute' || !update.kind) &&
                          isSingleClowdyPlanCommand(shellCommandText(tool.input) ?? '')
                      ) {
                          this.workPlans.sync(this.getWorkPlan() ?? { steps: [] });
                          return [];
                      }
                      const observed = this.workPlans.observe({
                          toolCallId: id,
                          toolName: tool.name,
                          rawNames: candidates,
                          input: tool.input,
                          output: tool.output,
                          state: tool.state,
                          runtimeTools: this.toolNames,
                      });
                      if (observed.intercepted && !tool.sent) this.suppressed.add(id);
                      return observed.events;
                  })()
                : [];

        // Keep failed and cancelled provider calls: they may have failed before the daemon created its row.
        // A dispatched failure can therefore appear twice, but an early failure remains visible.
        if (this.suppressed.has(id) && tool.state !== 'error') {
            tool.images = undefined;
            return planEvents;
        }

        const event: ToolEvent = {
            type: 'tool',
            toolCallId: id,
            name: tool.name,
            input: tool.input ?? {},
            state: tool.state,
            ...(tool.output !== undefined && { output: tool.output }),
            ...(tool.error !== undefined && { error: tool.error }),
            ...(tool.images !== undefined && { images: tool.images }),
            ...(tool.imageError !== undefined && { imageError: tool.imageError }),
            ...(tool.agentId !== undefined && { agentId: tool.agentId }),
        };
        const signature = createHash('sha256').update(JSON.stringify(event)).digest('hex');

        if (signature === tool.sent) {
            return planEvents;
        }

        tool.sent = signature;
        this.imageCacheSize -= this.imageCache.get(id) ?? 0;
        this.imageCache.delete(id);
        const size = tool.images?.reduce((sum, image) => sum + image.data.length, 0) ?? 0;
        if (size) {
            this.imageCache.set(id, size);
            this.imageCacheSize += size;
        }
        while (this.imageCacheSize > 16 * 1024 * 1024) {
            const oldest = this.imageCache.keys().next().value;
            if (oldest === undefined) break;
            this.evictImages(oldest);
        }

        return [...planEvents, event];
    }
}

function shellCommandText(input: unknown): string | undefined {
    if (typeof input === 'string') return input;
    if (!isRecord(input)) return undefined;
    for (const key of ['command', 'cmd', 'CommandLine']) {
        const value = input[key];
        if (typeof value === 'string' && value.trim()) return value;
    }
    return undefined;
}

/**
 * The agent's reasoning as it streams, one thought at a time. A chunk under another id than the open thought's starts a new one, and so does anything
 * that closes it (the mappers close it when a message or a tool call begins, so a thought never runs into what follows). The runtime's writer ends a thought
 * on its own when anything else of the session comes, so a missed close shows no wrong item.
 */
export class Thought {
    private text = '';
    private open = false;
    private openId?: string;
    /** The ids of the thoughts that were closed, so a whole thought that comes again is not shown twice. */
    private closed = new Set<string>();

    /** Adds `delta` to the thought called `messageId` (an agent may name none). A new id is a new thought, even with nothing between. */
    append(delta: string, messageId?: string, agentId?: string): EngineEvent[] {
        const events: EngineEvent[] = [];

        if (this.open && messageId !== undefined && this.openId !== undefined && messageId !== this.openId) {
            events.push(...this.close(agentId));
        }

        if (!delta) {
            return events;
        }

        this.open = true;
        this.openId ??= messageId;
        this.text += delta;
        events.push({ type: 'thought', delta, done: false, ...(agentId !== undefined && { agentId }) });

        return events;
    }

    /**
     * A thought the agent sends whole, as it has it now (ACP v2 upserts them): the stream only grows, so what shows is what the open thought lacks. One that
     * was shown and closed already, or that does not continue the open thought, adds nothing.
     */
    upsert(messageId: string, text: string, agentId?: string): EngineEvent[] {
        if (this.open && this.openId === messageId) {
            return text.startsWith(this.text) ? this.append(text.slice(this.text.length), messageId, agentId) : [];
        }

        return this.closed.has(messageId) ? [] : this.append(text, messageId, agentId);
    }

    /** Ends the open thought, if there is one. */
    close(agentId?: string): EngineEvent[] {
        if (!this.open) {
            return [];
        }

        if (this.openId !== undefined) {
            this.closed.add(this.openId);
        }

        this.text = '';
        this.open = false;
        this.openId = undefined;

        return [{ type: 'thought', delta: '', done: true, ...(agentId !== undefined && { agentId }) }];
    }
}

/**
 * An assistant message as it streams. The session's own and each sub-agent's are kept apart (one `Message` each), so one never closes or joins
 * another.
 */
export class Message {
    private text = '';
    private open = false;
    private openId?: string;
    private last = '';
    /** The ids of the messages that were closed, so a whole message that comes again is not shown twice. */
    private closed = new Set<string>();

    /** `ids`: the event that closes a message says the agent's id of it (`EngineEvent` `text`, `messageId`), for a session whose agent can be cut at one. */
    constructor(private ids = false) {}

    get isOpen(): boolean {
        return this.open;
    }

    /** The text of the last message so far: what `done` reports. */
    result(): string | undefined {
        return (this.open ? this.text : this.last).trim() || undefined;
    }

    /** Adds `delta` to the message called `messageId` (an agent may name none). A new id is a new message, even with nothing between. */
    append(delta: string, messageId: string | undefined, agentId?: string): EngineEvent[] {
        const events: EngineEvent[] = [];

        if (this.open && messageId !== undefined && this.openId !== undefined && messageId !== this.openId) {
            events.push(...this.close(agentId));
        }

        if (!delta) {
            return events;
        }

        this.open = true;
        this.openId ??= messageId;
        this.text += delta;
        events.push({ type: 'text', delta, done: false, ...(agentId !== undefined && { agentId }) });

        return events;
    }

    /**
     * A message the agent sends whole, as it has it now (ACP v2 upserts them): the stream only grows, so what shows is what the open message
     * lacks. One that was shown and closed already, or that does not continue the open message, adds nothing.
     */
    upsert(messageId: string, text: string, agentId?: string): EngineEvent[] {
        if (this.open && this.openId === messageId) {
            return text.startsWith(this.text) ? this.append(text.slice(this.text.length), messageId, agentId) : [];
        }

        return this.closed.has(messageId) ? [] : this.append(text, messageId, agentId);
    }

    /** Whether a message called `messageId` could repeat the last closed one: nothing is open, the id is new, and there is a last message to repeat. */
    mayRepeat(messageId: string): boolean {
        return !this.open && !this.closed.has(messageId) && this.last.trim() !== '';
    }

    /** Whether `text`, a message so far, is still the start of what the last closed message said, or all of it. */
    startsLast(text: string): boolean {
        return this.last.trim().startsWith(text.trim());
    }

    /**
     * Whether `text` is a whole message that says again what the last closed message said, under another id (the turn that follows a steer repeats
     * the answer the steer was folded into). It is remembered as shown, so it adds nothing now and nothing when the agent sends it again.
     */
    repeats(messageId: string, text: string): boolean {
        if (this.open || this.closed.has(messageId) || !this.last.trim() || text.trim() !== this.last.trim()) {
            return false;
        }

        this.closed.add(messageId);

        return true;
    }

    /** Forgets the last closed message: a turn that says nothing has no result of its own. */
    forget(): void {
        this.last = '';
    }

    /** Ends the open message, if there is one. */
    close(agentId?: string): EngineEvent[] {
        if (!this.open) {
            return [];
        }

        const messageId = this.openId;

        this.open = false;

        if (messageId !== undefined) {
            this.closed.add(messageId);
        }

        this.openId = undefined;
        this.last = this.text;
        this.text = '';

        return [
            {
                type: 'text',
                delta: '',
                done: true,
                ...(agentId !== undefined && { agentId }),
                ...(this.ids && messageId !== undefined && { messageId }),
            },
        ];
    }
}

/** Holds a short leading message fragment while checking whether it is an inline quota banner (`⚠ Individual quota reached...`). */
export class QuotaBannerFilter {
    private pending = '';
    private messageId?: string;
    private detected = false;

    push(delta: string, messageId: string | undefined, message: Message, thought: Thought): EngineEvent[] {
        if (this.detected) {
            return [];
        }

        if (!message.isOpen) {
            const events: EngineEvent[] = [];

            if (
                this.pending &&
                messageId !== undefined &&
                this.messageId !== undefined &&
                messageId !== this.messageId
            ) {
                events.push(...this.flush(message, thought));
            }

            if (!this.detected && (this.pending !== '' || couldBeQuotaBannerPrefix(delta))) {
                const candidate = `${this.pending}${delta}`;

                if (couldBeQuotaBannerPrefix(candidate)) {
                    this.pending = candidate;
                    this.messageId ??= messageId;

                    return events;
                }

                this.pending = '';
                const flushedId = this.messageId ?? messageId;

                this.messageId = undefined;

                return [...events, ...thought.close(), ...message.append(candidate, flushedId)];
            }
        }

        return [...thought.close(), ...message.append(delta, messageId)];
    }

    flush(message: Message, thought: Thought): EngineEvent[] {
        if (!this.pending) {
            return [];
        }

        const text = this.pending;
        const messageId = this.messageId;

        this.pending = '';
        this.messageId = undefined;

        const quota = parseQuotaBanner(text);

        if (quota) {
            this.detected = true;

            return [
                {
                    type: 'limit',
                    status: 'rejected',
                    ...(quota.resetsAt !== undefined && { resetsAt: quota.resetsAt }),
                },
            ];
        }

        return [...thought.close(), ...message.append(text, messageId)];
    }
}

/** The tokens a prompt used, as an agent reports them. */
export interface Tokens {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cachedReadTokens?: number | null;
    cachedWriteTokens?: number | null;
    /** Aggregated cache data in v2; null means no measured requests in the aggregate. */
    cache?: Partial<CacheUsage> | null;
}

export function cacheOf(tokens: Tokens | null | undefined): Partial<CacheUsage> | undefined {
    if (tokens?.cache !== undefined) return tokens.cache ?? undefined;
    const readTokens = tokens?.cachedReadTokens ?? undefined;
    const writeTokens = tokens?.cachedWriteTokens ?? undefined;
    if (readTokens === undefined && writeTokens === undefined) return undefined;
    const inputTokens =
        tokens?.inputTokens == null ? undefined : tokens.inputTokens + (readTokens ?? 0) + (writeTokens ?? 0);
    if (inputTokens === 0) return undefined;
    return {
        ...(inputTokens !== undefined && { inputTokens }),
        ...(readTokens !== undefined && { readTokens }),
        ...(writeTokens !== undefined && { writeTokens }),
    };
}

/** A `usage_update`: the window's fill, the session's cost so far, and whatever rides in its `_meta`. */
export interface UsageFacts {
    used: number;
    size: number;
    cost?: { amount: number; currency: string } | null;
    _meta?: Json | null;
}

/** The numbers an agent reports along the way: the session's cumulative cost, the window's fill, and rate limit signals. */
export class Gauges {
    /** The session's cumulative cost in USD, as of the latest `usage_update`. */
    cost?: number;
    private sawCost = false;
    private sawTurnCost = false;
    private completedUsageModel?: string | null;
    private usageModel?: string | null;
    private configuredUsageModel?: string | null;
    private limit?: string;
    private fill?: string;
    private model?: string;

    constructor(
        private log?: (line: string) => void,
        private compactWindow?: (model?: string) => number | undefined,
        private configuredModel?: string
    ) {}

    /** A config update replaces the entire list, including a previous model select that the agent no longer advertises. */
    setConfigOptions(options: unknown): void {
        if (!Array.isArray(options)) return;
        const models = options.filter(
            (option: unknown): option is Json =>
                isRecord(option) && option.type === 'select' && option.category === 'model'
        );
        const [model] = models;
        this.configuredModel = undefined;
        if (models.length !== 1 || !model || typeof model.currentValue !== 'string' || !Array.isArray(model.options)) {
            return;
        }

        const current = model.currentValue;
        const choices = model.options.flatMap((choice: unknown) =>
            isRecord(choice) && Array.isArray(choice.options) ? choice.options : [choice]
        );
        if (choices.some((choice: unknown) => isRecord(choice) && choice.value === current)) {
            this.configuredModel = current;
        }
    }

    /** Keep the selection at each observed reading so usage within a turn can omit an ambiguous model. */
    private noteUsageSelection(): void {
        const current = this.configuredModel ?? null;
        if (this.configuredUsageModel === undefined) this.configuredUsageModel = current;
        else if (this.configuredUsageModel !== current) this.configuredUsageModel = null;
    }

    update(update: UsageFacts): EngineEvent[] {
        if (update.cost && update.cost.currency === 'USD' && Number.isFinite(update.cost.amount)) {
            this.sawTurnCost ||= this.cost !== update.cost.amount;
            this.cost = update.cost.amount;
            this.sawCost = true;
        }

        this.noteUsageSelection();
        const model = update._meta?.['_claude/model'];
        if (typeof model === 'string' && model) {
            this.model = model;
            if (this.usageModel !== null) {
                this.usageModel = this.usageModel === undefined || this.usageModel === model ? model : null;
            }
        } else if (model === null || update._meta === null) {
            this.model = undefined;
        }

        return [...this.context(update), ...this.rateLimit(update)];
    }

    /** A v2 report can combine several turns. Resolve each model while its provider evidence is still scoped to that turn. */
    noteTurnUsage(tokens: Tokens | null | undefined): void {
        const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } = tokens ?? {};
        const measuredTokens = [inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens].some(
            count => (count ?? 0) > 0
        );
        if (measuredTokens) this.noteUsageSelection();
        if (measuredTokens || this.sawTurnCost) this.includeTurnModel();
        this.clearTurnModel();
    }

    private includeTurnModel(): void {
        const configured = this.configuredUsageModel === undefined ? this.configuredModel : this.configuredUsageModel;
        const selection = configured?.toLowerCase();
        const fallback = selection === 'auto' || selection === 'default' ? null : (configured ?? null);
        const model = this.usageModel === undefined ? fallback : this.usageModel;
        if (this.completedUsageModel === undefined) this.completedUsageModel = model;
        else if (this.completedUsageModel !== model) this.completedUsageModel = null;
    }

    private clearTurnModel(): void {
        this.sawTurnCost = false;
        this.usageModel = undefined;
        this.configuredUsageModel = undefined;
    }

    /** Tokens and cost since the last usage report. A session first seen on resume has no known cost baseline. */
    usage(tokens: Tokens | null | undefined, costBefore: number | undefined): EngineEvent[] {
        const costUsd =
            this.sawCost && this.cost !== undefined && costBefore !== undefined && this.cost >= costBefore
                ? this.cost - costBefore
                : undefined;
        if (this.completedUsageModel === undefined || this.sawTurnCost) {
            this.includeTurnModel();
        }
        const model = this.completedUsageModel;
        this.sawCost = false;
        this.completedUsageModel = undefined;
        this.clearTurnModel();
        const inputTokens =
            tokens?.inputTokens == null
                ? undefined
                : tokens.inputTokens + (tokens.cachedReadTokens ?? 0) + (tokens.cachedWriteTokens ?? 0);
        const outputTokens = tokens?.outputTokens ?? undefined;
        const cache = cacheOf(tokens);
        if (inputTokens === undefined && outputTokens === undefined && !cache && costUsd === undefined) {
            return [];
        }

        return [
            {
                type: 'usage',
                ...(inputTokens !== undefined && { inputTokens }),
                ...(outputTokens !== undefined && { outputTokens }),
                ...(cache && { cache }),
                ...(costUsd !== undefined && { costUsd }),
                ...(model && { model }),
            },
        ];
    }

    /** The window's fill, when the agent reports one that makes sense. The agents repeat it with every update. */
    private context({ used, size }: { used: number; size: number }): EngineEvent[] {
        if (!Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size <= 0) {
            return [];
        }

        const compactWindow = this.compactWindow?.(this.model);
        const window = compactWindow === undefined ? size : Math.min(size, compactWindow);
        const signature = `${used}/${window}`;

        if (signature === this.fill) {
            return [];
        }

        this.fill = signature;

        return [{ type: 'context', used, size: window }];
    }

    private rateLimit(update: UsageFacts): EngineEvent[] {
        // Claude's adapter forwards the SDK's rate-limit info; no other agent says anything about quotas.
        const info = update._meta?.['_claude/rateLimit'];

        if (!isRecord(info)) {
            return [];
        }

        this.log?.(`rate limit ${JSON.stringify(info)}`);

        if (info.status !== 'allowed_warning' && info.status !== 'rejected') {
            return [];
        }

        const event: EngineEvent = {
            type: 'limit',
            status: info.status === 'rejected' ? 'rejected' : 'warning',
            ...(typeof info.rateLimitType === 'string' && { kind: info.rateLimitType }),
            ...(typeof info.utilization === 'number' && { utilization: info.utilization }),
            ...(typeof info.resetsAt === 'number' && { resetsAt: info.resetsAt }),
        };
        const signature = JSON.stringify(event);

        // The adapter repeats the same info with every update.
        if (signature === this.limit) {
            return [];
        }

        this.limit = signature;

        return [event];
    }
}

/** Keep provider checklist snapshots compact in the run and event feed. */
export function workPlanOf(
    entries: readonly RawWorkPlanStep[],
    id?: string
): Extract<EngineEvent, { type: 'work_plan' }> {
    return {
        type: 'work_plan',
        plan: normalizeWorkPlan(entries, { id }),
    };
}
