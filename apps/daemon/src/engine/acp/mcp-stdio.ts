import { readDeferredAnswer } from '../tool-result';

/**
 * The MCP server an agent starts to reach the runtime's tools: MCP over stdio (one JSON message per line), with the
 * list and every call forwarded to the daemon's `ToolBridge`. It runs in the agent's process tree, not in the daemon,
 * and only does `initialize`, `ping`, `tools/list` and `tools/call`, which is all a tools-only server needs.
 */

interface Message {
    jsonrpc?: string;
    id?: number | string;
    method?: string;
    params?: Record<string, unknown>;
    result?: { action?: string; content?: Record<string, unknown> };
    error?: unknown;
}

interface BridgeEnv {
    CLOWDY_BRIDGE_URL?: string;
    CLOWDY_BRIDGE_TOKEN?: string;
    CLOWDY_ELICITATION?: string;
}

const FALLBACK_PROTOCOL = '2025-06-18';

export interface McpBridgeIo {
    input: AsyncIterable<string | Uint8Array>;
    write(line: string): void | Promise<void>;
    env: BridgeEnv;
    fetch: typeof fetch;
}

/** Serves MCP until `input` ends. */
export async function runMcpBridge(io: McpBridgeIo): Promise<void> {
    const base = io.env.CLOWDY_BRIDGE_URL;
    const headers = { authorization: `Bearer ${io.env.CLOWDY_BRIDGE_TOKEN}`, 'content-type': 'application/json' };
    const calls = new Map<number | string, AbortController>();
    const elicitations = new Map<string, (result: Message) => void>();
    let nextElicitation = 0;
    const send = (message: object) => io.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const reply = (id: number | string, result: object) => send({ id, result });
    const fail = (id: number | string, code: number, message: string) => send({ id, error: { code, message } });

    async function handle(message: Message): Promise<void> {
        const { id, method, params = {} } = message;

        if (method === undefined && typeof id === 'string' && elicitations.has(id)) {
            elicitations.get(id)?.(message);
            return;
        }

        if (method === 'notifications/cancelled') {
            calls.get(params.requestId as number | string)?.abort();

            return;
        }

        if (id === undefined || method === undefined) {
            return;
        }

        if (!base) {
            fail(id, -32603, 'CLOWDY_BRIDGE_URL is not set');

            return;
        }

        switch (method) {
            case 'initialize':
                reply(id, {
                    protocolVersion:
                        typeof params.protocolVersion === 'string' ? params.protocolVersion : FALLBACK_PROTOCOL,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'clowdy', version: '1' },
                });
                break;
            case 'ping':
                reply(id, {});
                break;
            case 'tools/list': {
                const response = await io.fetch(`${base}/tools`, { headers });

                if (!response.ok) {
                    fail(id, -32603, `The daemon refused the tool list (${response.status})`);

                    return;
                }

                reply(id, (await response.json()) as object);
                break;
            }
            case 'tools/call': {
                const controller = new AbortController();
                const deliveryId =
                    typeof params.name === 'string' && params.name.startsWith('browser_')
                        ? crypto.randomUUID()
                        : undefined;
                let mayNeedAck = !!deliveryId;
                let safeToAck = true;

                calls.set(id, controller);

                try {
                    if (params.name === 'ask_user' && io.env.CLOWDY_ELICITATION === '1') {
                        const requestId = `clowdy-question-${++nextElicitation}`;
                        let onAbort: (() => void) | undefined;
                        const answer = await new Promise<Message>(resolve => {
                            elicitations.set(requestId, resolve);
                            onAbort = () => {
                                send({ method: 'notifications/cancelled', params: { requestId } });
                                resolve({ error: 'cancelled' });
                            };
                            controller.signal.addEventListener('abort', onAbort, { once: true });
                            send({
                                id: requestId,
                                method: 'elicitation/create',
                                params: {
                                    mode: 'form',
                                    message: 'Clowdy question',
                                    requestedSchema: {
                                        type: 'object',
                                        properties: {
                                            clowdy_answer: {
                                                type: 'string',
                                                description: JSON.stringify(params.arguments),
                                            },
                                        },
                                        required: ['clowdy_answer'],
                                    },
                                },
                            });
                        });
                        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
                        elicitations.delete(requestId);
                        if (!controller.signal.aborted) {
                            if (
                                answer.result?.action === 'accept' &&
                                typeof answer.result.content?.clowdy_answer === 'string'
                            ) {
                                const word = answer.result.content.clowdy_answer;
                                const deferred = readDeferredAnswer(word, io.env.CLOWDY_BRIDGE_TOKEN ?? '');
                                let content: object[] = [{ type: 'text', text: JSON.stringify({ answer: word }) }];
                                if (deferred) {
                                    // A missing or expired ticket still returns the answer and its file paths.
                                    content = [{ type: 'text', text: deferred.text }];
                                    try {
                                        const response = await io.fetch(`${base}/question-result`, {
                                            method: 'POST',
                                            headers,
                                            body: JSON.stringify({ ticket: deferred.ticket }),
                                            signal: controller.signal,
                                            timeout: false,
                                        });
                                        if (response.ok) {
                                            const result = (await response.json()) as { content?: object[] };
                                            if (Array.isArray(result.content)) content = result.content;
                                        }
                                    } catch {
                                        // The original text contains paths for every file.
                                    }
                                }
                                if (!controller.signal.aborted) reply(id, { content });
                            } else if (answer.result?.action === 'cancel' || answer.result?.action === 'decline') {
                                reply(id, {
                                    content: [{ type: 'text', text: 'The question was cancelled' }],
                                    isError: true,
                                });
                            } else {
                                const detail =
                                    typeof answer.error === 'object' &&
                                    answer.error !== null &&
                                    'message' in answer.error &&
                                    typeof answer.error.message === 'string'
                                        ? `: ${answer.error.message}`
                                        : '';
                                reply(id, {
                                    content: [{ type: 'text', text: `Could not show the question${detail}` }],
                                    isError: true,
                                });
                            }
                        }
                        break;
                    }
                    const response = await io.fetch(`${base}/call`, {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({
                            name: params.name,
                            arguments: params.arguments,
                            ...(deliveryId && { deliveryId }),
                        }),
                        signal: controller.signal,
                        timeout: false,
                    });

                    if (!response.ok) {
                        fail(id, -32603, `The daemon refused the call (${response.status})`);

                        return;
                    }

                    const { isError, text, content, deliveryTicket } = (await response.json()) as {
                        isError: boolean;
                        text: string;
                        content?: object[];
                        deliveryTicket?: string;
                    };
                    if (!deliveryTicket) mayNeedAck = false;
                    if (deliveryTicket) {
                        if (deliveryTicket !== deliveryId) throw new Error('Invalid browser delivery ticket');
                        if (!controller.signal.aborted) {
                            safeToAck = false;
                            await io.write(
                                `${JSON.stringify({ jsonrpc: '2.0', id, result: { content: content ?? [{ type: 'text', text }], ...(isError && { isError: true }) } })}\n`
                            );
                            safeToAck = true;
                        }
                    } else if (!controller.signal.aborted) {
                        reply(id, { content: content ?? [{ type: 'text', text }], ...(isError && { isError: true }) });
                    }
                } catch (error) {
                    if (!controller.signal.aborted) {
                        reply(id, {
                            content: [
                                { type: 'text', text: `The daemon could not be reached: ${(error as Error).message}` },
                            ],
                            isError: true,
                        });
                    }
                } finally {
                    if (deliveryId && mayNeedAck && safeToAck) {
                        await io
                            .fetch(`${base}/delivery-ack`, {
                                method: 'POST',
                                headers,
                                body: JSON.stringify({ ticket: deliveryId }),
                                timeout: false,
                            })
                            .catch(() => undefined);
                    }
                    calls.delete(id);
                }

                break;
            }
            default:
                fail(id, -32601, `Method not found: ${method}`);
        }
    }

    const decoder = new TextDecoder();
    let buffer = '';
    const pending = new Set<Promise<void>>();

    for await (const chunk of io.input) {
        buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });

        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
            const line = buffer.slice(0, end).trim();

            buffer = buffer.slice(end + 1);

            if (!line) {
                continue;
            }

            let message: Message;

            try {
                message = JSON.parse(line) as Message;
            } catch {
                continue;
            }

            const task = handle(message)
                .catch(error => message.id !== undefined && fail(message.id, -32603, (error as Error).message))
                .then(() => undefined)
                .finally(() => pending.delete(task));

            pending.add(task);
        }
    }

    for (const controller of calls.values()) controller.abort();
    await Promise.allSettled(pending);
}

if (import.meta.main) {
    await runMcpBridge({
        input: process.stdin,
        write: line =>
            new Promise<void>((resolve, reject) =>
                process.stdout.write(line, error => (error ? reject(error) : resolve()))
            ),
        env: process.env as BridgeEnv,
        fetch,
    });
}
