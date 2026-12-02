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

/** Rewrite provider extensions before SDK validation and wait for each notification handler before advancing the wire. */
export function subagentTransport(
    input: ReadableStream<Uint8Array>,
    adapter: V1SubagentAdapter,
    signal: AbortSignal
): { input: ReadableStream<Uint8Array>; acknowledge(update: SessionUpdate): boolean } {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const marker = crypto.randomUUID();
    let pending = '';
    let acknowledge: (() => void) | undefined;

    const writeLine = async (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
        if (Buffer.byteLength(text) > 32 * 1024 * 1024)
            throw new Error('Incoming ACP data exceeds the 32 MiB message limit');
        let notification = false;
        try {
            const message = JSON.parse(text);
            notification = message?.method === 'session/update' && !('id' in message);
            if (notification && message.params?.update) {
                const notice = adapter.decode(message.params.update);
                if (notice) {
                    message.params.update = {
                        sessionUpdate: 'subagent_update',
                        sessionId: notice.id,
                        _meta: { clowdyV1Subagent: notice },
                    };
                    text = JSON.stringify(message);
                }
            }
        } catch {
            // Let the SDK reject malformed input as it normally does.
        }
        controller.enqueue(encoder.encode(`${text}\n`));
        if (!notification || signal.aborted) return;

        // The SDK dispatches notification handlers asynchronously and can otherwise resolve a following response first. This private,
        // valid notification crosses the same router after the original, even when the original was malformed and rejected there.
        const sentinel = {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
                sessionId: marker,
                update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: '' },
                    _meta: { clowdyBarrier: marker },
                },
            },
        };
        await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                acknowledge = undefined;
            };
            const abort = () => {
                cleanup();
                resolve();
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error('ACP notification handler did not acknowledge the stream'));
            }, 10_000);
            acknowledge = () => {
                cleanup();
                resolve();
            };
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            else controller.enqueue(encoder.encode(`${JSON.stringify(sentinel)}\n`));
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
                },
                async flush(controller) {
                    pending += decoder.decode();
                    if (pending) await writeLine(pending, controller);
                },
            })
        ),
        acknowledge(update) {
            if (update._meta?.clowdyBarrier !== marker) return false;
            acknowledge?.();
            return true;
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
                    mapper: new UpdateMapper(this.options),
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
