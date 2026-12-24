import { UpdateMapper } from './mapper';

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable';
import type { EngineEvent } from '../types';
import type { MapperOptions } from './mapper';

export interface V1SubagentNotice {
    id: string;
    state: 'running' | 'done' | 'error' | 'cancelled';
    toolCallId?: string;
    name?: string;
    task?: string;
}
export interface V1SubagentAdapter {
    decode(update: unknown): V1SubagentNotice | undefined;
}

/** The SDK 2.7 v1 union. Unknown variants are already rejected by its session router. */
const SDK_UPDATES = new Set([
    'user_message_chunk',
    'agent_message_chunk',
    'agent_thought_chunk',
    'tool_call',
    'tool_call_update',
    'plan',
    'plan_update',
    'plan_removed',
    'available_commands_update',
    'current_mode_update',
    'config_option_update',
    'session_info_update',
    'usage_update',
    'notice',
    'compaction_update',
    'compaction_summary_chunk',
    'prompt_suggestions_update',
    'subagent_update',
    'session_message',
    'session_message_chunk',
]);

/** Acknowledge the original update after its handler applies it, before reading the following wire line. */
export function subagentTransport(
    input: ReadableStream<Uint8Array>,
    adapter: V1SubagentAdapter,
    signal: AbortSignal
): {
    input: ReadableStream<Uint8Array>;
    routed(update: SessionUpdate, queued: boolean): void;
    consumed(update: SessionUpdate): void;
} {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const marker = crypto.randomUUID();
    let pending = '';
    let routed: ((queued: boolean) => void) | undefined;
    let consumed: (() => void) | undefined;

    const writeLine = async (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
        if (Buffer.byteLength(text) > 32 * 1024 * 1024)
            throw new Error('Incoming ACP data exceeds the 32 MiB message limit');
        let notification = false;
        try {
            const message = JSON.parse(text);
            notification = message?.method === 'session/update' && !('id' in message);
            if (notification) {
                if (
                    typeof message.params?.sessionId !== 'string' ||
                    !message.params?.update ||
                    typeof message.params.update !== 'object' ||
                    Array.isArray(message.params.update)
                )
                    return;
                const notice = adapter.decode(message.params.update);
                if (notice) {
                    message.params.update = {
                        sessionUpdate: 'subagent_update',
                        sessionId: notice.id,
                        _meta: { clowdyV1Subagent: notice },
                    };
                }
                if (!SDK_UPDATES.has(message.params.update.sessionUpdate)) return;
                const meta = message.params.update._meta;
                message.params.update._meta = {
                    ...(meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}),
                    clowdyBarrier: marker,
                };
                text = JSON.stringify(message);
            }
        } catch {
            // Malformed JSON goes to the SDK's normal parse-error path.
        }
        if (!notification || signal.aborted) {
            controller.enqueue(encoder.encode(`${text}\n`));
            return;
        }
        await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                routed = undefined;
                consumed = undefined;
            };
            const abort = () => {
                cleanup();
                resolve();
            };
            // A recognized but malformed update cannot reach the handler. Fail closed rather than let a response overtake it.
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error('ACP session update was not acknowledged'));
            }, 1000);
            consumed = () => {
                cleanup();
                resolve();
            };
            routed = queued => {
                clearTimeout(timer);
                if (!queued) consumed?.();
            };
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            else controller.enqueue(encoder.encode(`${text}\n`));
        });
    };
    return {
        input: input.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                async transform(chunk, controller) {
                    pending += decoder.decode(chunk, { stream: true });
                    let end = pending.indexOf('\n');
                    while (end !== -1) {
                        const text = pending.slice(0, end);
                        pending = pending.slice(end + 1);
                        await writeLine(text, controller);
                        end = pending.indexOf('\n');
                    }
                    if (Buffer.byteLength(pending) > 32 * 1024 * 1024)
                        throw new Error('Incoming ACP data exceeds the 32 MiB message limit');
                },
                async flush(controller) {
                    pending += decoder.decode();
                    if (pending) await writeLine(pending, controller);
                },
            })
        ),
        routed(update, queued) {
            if (update._meta?.clowdyBarrier === marker) routed?.(queued);
        },
        consumed(update) {
            if (update._meta?.clowdyBarrier === marker) consumed?.();
        },
    };
}

interface Child {
    mapper: UpdateMapper;
    name: string;
    parent?: string;
    call?: string;
    ended: boolean;
}
/** Each child has its own message and tool ledger. */
export class V1Subagents {
    private children = new Map<string, Child>();
    constructor(
        private root: UpdateMapper,
        private options: MapperOptions
    ) {}
    update(sessionId: string, update: SessionUpdate, rootId: string): EngineEvent[] {
        if (update.sessionUpdate === 'subagent_update') {
            const notice = update._meta?.clowdyV1Subagent as V1SubagentNotice | undefined;
            if (
                !notice ||
                (sessionId !== rootId && (!this.children.has(sessionId) || this.children.get(sessionId)?.ended))
            )
                return [];
            let child = this.children.get(notice.id);
            if (!child) {
                if (notice.state !== 'running') return [];
                const parent = sessionId === rootId ? undefined : sessionId;
                const owner = parent ? this.children.get(parent)?.mapper : this.root;
                const input = notice.toolCallId ? owner?.toolInput(notice.toolCallId) : undefined;
                const fields = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
                const prompt = typeof fields.prompt === 'string' ? fields.prompt : notice.task;
                const description = typeof fields.description === 'string' ? fields.description : undefined;
                child = {
                    mapper: new UpdateMapper({ ...this.options, suppressBrowserRows: false, suppressPlanRows: false }),
                    name: notice.name || 'Sub-agent',
                    parent,
                    call: notice.toolCallId,
                    ended: false,
                };
                this.children.set(notice.id, child);
                return [
                    {
                        type: 'subagent',
                        agentId: notice.id,
                        ...(parent && { parentAgentId: parent }),
                        ...(child.call && { parentToolCallId: child.call }),
                        name: child.name,
                        ...(description && { description }),
                        ...(prompt && { prompt }),
                        state: 'running',
                    },
                ];
            }
            if (
                child.ended ||
                notice.state === 'running' ||
                child.parent !== (sessionId === rootId ? undefined : sessionId)
            )
                return [];
            child.ended = true;
            const summary = child.mapper.result();
            return [
                ...this.tag(child.mapper.close(), notice.id),
                {
                    type: 'subagent',
                    agentId: notice.id,
                    ...(child.parent && { parentAgentId: child.parent }),
                    ...(child.call && { parentToolCallId: child.call }),
                    name: child.name,
                    state: notice.state,
                    ...(notice.state === 'done' && summary && { summary }),
                },
            ];
        }
        const child = this.children.get(sessionId);
        return child && !child.ended ? this.tag(child.mapper.update(update), sessionId) : [];
    }
    finish(): EngineEvent[] {
        const events: EngineEvent[] = [];
        for (const [id, child] of this.children) {
            if (child.ended) continue;
            child.ended = true;
            events.push(...this.tag(child.mapper.close(), id), {
                type: 'subagent',
                agentId: id,
                ...(child.parent && { parentAgentId: child.parent }),
                ...(child.call && { parentToolCallId: child.call }),
                name: child.name,
                state: 'cancelled',
            });
        }
        return events;
    }
    private tag(events: EngineEvent[], id: string): EngineEvent[] {
        return events.flatMap(event =>
            event.type === 'text' || event.type === 'thought' || event.type === 'tool'
                ? [{ ...event, agentId: id }]
                : []
        );
    }
}
