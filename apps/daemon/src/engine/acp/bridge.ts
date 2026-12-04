import { randomBytes } from 'node:crypto';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_ATTACHMENTS_PER_MESSAGE } from '@clowdy/protocol';

import { errorMessage } from '../../errors';
import { deferredAnswer, resultDelivery, resultFiles, resultImage, resultIsCurrent } from '../tool-result';
import { promptImages } from './prompt-images';

import type { McpServerStdio } from '@agentclientprotocol/sdk/unstable';
import type { ToolDefinition } from '../types';

/** The name the runtime's tools go by in an agent's tool list. */
export const BRIDGE_SERVER_NAME = 'clowdy';

/**
 * The program an agent starts as an MCP server: it speaks MCP on stdio and forwards every call to the daemon (`mcp-stdio.ts`).
 * It sits beside the module that runs this line: `mcp-stdio.ts` next to this file in the sources, `mcp-stdio.js` next to
 * `main.js` in a bundle (`scripts/bundle.ts`), so its extension is this module's.
 */
const MCP_ENTRY = fileURLToPath(new URL(`./mcp-stdio${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

interface Registration {
    tools: Map<string, ToolDefinition>;
    signal: AbortSignal;
    imageCapable: boolean;
    deferred: Map<string, { result: unknown; expires: number; timer: ReturnType<typeof setTimeout> }>;
    stop(): void;
}

const DEFERRED_TTL_MS = 5 * 60 * 1000;
const MAX_DEFERRED = 16;

/** What the model reads of a tool's result: strings as they are, no result as "ok", anything else as JSON. */
function resultText(result: unknown): string {
    if (result === undefined) {
        return 'ok';
    }

    return typeof result === 'string' ? result : JSON.stringify(result);
}

/** Keep the prompt's aggregate limits when a result carries both a capture and uploaded files. */
async function resultContent(text: string, result: unknown, capable: boolean) {
    const blocks = await promptImages(text, resultFiles(result), capable);
    const image = resultImage(result);
    if (!capable || !image || Buffer.byteLength(JSON.stringify(text)) > 4 * 1024 * 1024) return blocks;

    const content = [blocks[0], { type: 'image' as const, ...image }];
    let count = 1;
    let total = Buffer.byteLength(image.data, 'base64');
    for (let i = 1; i + 1 < blocks.length; i += 2) {
        const attachment = blocks[i + 1];
        if (attachment.type !== 'image') continue;
        const size = Buffer.byteLength(attachment.data, 'base64');
        if (count >= MAX_ATTACHMENTS_PER_MESSAGE || total + size > 8 * 1024 * 1024) continue;
        content.push(blocks[i], attachment);
        total += size;
        count++;
    }
    return content;
}

/** Where the `clowdy` command of one session reaches its tools: the listener and the session's credential, which the agent process gets in its environment. */
export interface CliAccess {
    url: string;
    auth: string;
}

/** What `register` hands back: the MCP server entry for `session/new`, the CLI's way in, and the end of this session's access. */
export interface BridgeAccess {
    /** Absent when every tool of the session is a shell command: then there is no MCP server to name. */
    server?: McpServerStdio;
    /** Absent when the session has no shell command. */
    cli?: CliAccess;
    setImageCapability(supported: boolean): void;
    /** Keep a bounded question result in memory for a single MCP exchange. */
    deferResult(result: unknown): string | undefined;
    dispose(): void;
}

/** A tool as `GET /cli/tools` lists it for the `clowdy` command (`cli/args.ts` reads it). */
const cliEntry = ({ name, description, inputSchema, cli }: ToolDefinition) => ({
    name,
    description,
    inputSchema,
    positional: [...(cli?.positional ?? [])],
    ...(cli?.stdin && { stdin: cli.stdin }),
});

/**
 * How an agent calls the runtime's tools. ACP has no way to register a tool, only to name MCP servers, and stdio is the
 * one transport every agent must support. So the agent starts a small MCP server (`mcp-stdio.ts`) that calls back here,
 * over a loopback listener, with a token that belongs to one session and stops working when the session ends.
 *
 * A tool marked as a shell command (`ToolDefinition.cli`) is not an MCP tool: the agent runs `clowdy <group> <command>` in its shell (`cli/clowdy.ts`),
 * which lists those tools at `GET /cli/tools` and calls them at `POST /call`, with the same token, given to the agent process as `CLOWDY_CLI_AUTH`.
 */
export class ToolBridge {
    private server?: ReturnType<typeof Bun.serve>;
    private registrations = new Map<string, Registration>();
    private deliveries = new Map<string, Map<string, (() => void) | null>>();

    /** Gives `tools` to one session. `signal` ends every call still running for it. */
    register(tools: ToolDefinition[], signal: AbortSignal, elicitation = false): BridgeAccess {
        const token = randomBytes(32).toString('hex');
        const url = `http://127.0.0.1:${this.listener().port}`;
        const ended = new AbortController();

        const registration: Registration = {
            tools: new Map(tools.map(tool => [tool.name, tool])),
            signal: AbortSignal.any([signal, ended.signal]),
            imageCapable: false,
            deferred: new Map(),
            stop: () => ended.abort(),
        };
        const clearDeferred = () => {
            for (const item of registration.deferred.values()) clearTimeout(item.timer);
            registration.deferred.clear();
        };
        registration.signal.addEventListener('abort', clearDeferred, { once: true });
        this.registrations.set(token, registration);

        return {
            setImageCapability: supported => {
                const registration = this.registrations.get(token);
                if (registration) registration.imageCapable = supported;
            },
            deferResult: result => {
                const registration = this.registrations.get(token);
                if (
                    !registration?.imageCapable ||
                    (!resultFiles(result).length && !resultImage(result)) ||
                    registration.signal.aborted ||
                    !resultIsCurrent(result)
                )
                    return undefined;
                const now = Date.now();
                for (const [id, item] of registration.deferred) {
                    if (item.expires <= now) {
                        clearTimeout(item.timer);
                        registration.deferred.delete(id);
                    }
                }
                if (registration.deferred.size >= MAX_DEFERRED) return undefined;
                const ticket = randomBytes(32).toString('hex');
                const timer = setTimeout(() => registration.deferred.delete(ticket), DEFERRED_TTL_MS);
                timer.unref();
                registration.deferred.set(ticket, { result, expires: now + DEFERRED_TTL_MS, timer });
                return deferredAnswer(ticket, resultText(result), token);
            },
            ...(tools.some(tool => !tool.cli) && {
                server: {
                    name: BRIDGE_SERVER_NAME,
                    command: process.execPath,
                    args: [MCP_ENTRY],
                    env: [
                        { name: 'CLOWDY_BRIDGE_URL', value: url },
                        { name: 'CLOWDY_BRIDGE_TOKEN', value: token },
                        ...(elicitation ? [{ name: 'CLOWDY_ELICITATION', value: '1' }] : []),
                    ],
                },
            }),
            ...(tools.some(tool => tool.cli) && { cli: { url, auth: token } }),
            // The end of the session also ends the calls it still has running.
            dispose: () => {
                ended.abort();
                clearDeferred();
                this.registrations.delete(token);
                const tickets = this.deliveries.get(token);
                if (tickets) {
                    for (const [ticket, release] of tickets) if (!release) tickets.delete(ticket);
                    if (!tickets.size) this.deliveries.delete(token);
                }
            },
        };
    }

    stop(): void {
        void this.server?.stop(true);
        this.server = undefined;
        for (const registration of this.registrations.values()) {
            for (const item of registration.deferred.values()) clearTimeout(item.timer);
            registration.deferred.clear();
        }
        this.registrations.clear();
    }

    private listener(): ReturnType<typeof Bun.serve> {
        // A call can wait on a person (`ask_user`) for as long as they take, so the connection has no idle timeout.
        this.server ??= Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            idleTimeout: 0,
            fetch: request => this.handle(request),
        });

        return this.server;
    }

    private async handle(request: Request): Promise<Response> {
        const token = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
        const { pathname } = new URL(request.url);
        if (pathname === '/delivery-ack' && request.method === 'POST' && token) {
            const body = (await request.json().catch(() => undefined)) as { ticket?: unknown } | undefined;
            const tickets = this.deliveries.get(token);
            const ticket = typeof body?.ticket === 'string' ? body.ticket : '';
            if (!/^[0-9a-f-]{36}$/.test(ticket)) return new Response('invalid delivery', { status: 400 });
            const release = tickets?.get(ticket);
            if (release) {
                tickets?.delete(ticket);
                if (!tickets?.size) this.deliveries.delete(token);
                release();
            } else if (this.registrations.has(token)) {
                const entries = tickets ?? new Map<string, (() => void) | null>();
                if (!entries.has(ticket) && entries.size >= 256) {
                    this.registrations.get(token)?.stop();
                    return new Response(null, { status: 204 });
                }
                entries.set(ticket, null);
                this.deliveries.set(token, entries);
            }
            return new Response(null, { status: 204 });
        }
        const registration = token ? this.registrations.get(token) : undefined;

        if (!registration) {
            return new Response('unauthorized', { status: 401 });
        }

        // The MCP server lists the model's tools, the CLI its commands; a call runs either.
        if (pathname === '/tools' && request.method === 'GET') {
            return Response.json({
                tools: [...registration.tools.values()]
                    .filter(tool => !tool.cli)
                    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
            });
        }

        if (pathname === '/cli/tools' && request.method === 'GET') {
            return Response.json({ tools: [...registration.tools.values()].filter(tool => tool.cli).map(cliEntry) });
        }

        if (pathname === '/question-result' && request.method === 'POST') {
            const body = (await request.json().catch(() => undefined)) as { ticket?: unknown } | undefined;
            const ticket = typeof body?.ticket === 'string' ? body.ticket : '';
            const deferred = registration.deferred.get(ticket);
            registration.deferred.delete(ticket);
            if (deferred) clearTimeout(deferred.timer);
            if (!deferred || deferred.expires <= Date.now() || registration.signal.aborted) {
                return new Response('question result unavailable', { status: 404 });
            }
            const text = resultText(deferred.result);
            const content = await resultContent(text, deferred.result, registration.imageCapable);
            if (registration.signal.aborted || request.signal.aborted) return new Response(null, { status: 499 });
            if (!resultIsCurrent(deferred.result)) return new Response('browser control was revoked', { status: 409 });
            return Response.json({ content });
        }

        if (pathname !== '/call' || request.method !== 'POST') {
            return new Response('not found', { status: 404 });
        }

        const body = (await request.json().catch(() => undefined)) as
            | { name?: unknown; arguments?: unknown; deliveryId?: unknown }
            | null
            | undefined;

        if (typeof body?.name !== 'string') {
            return new Response('a call needs a JSON body with the name of a tool', { status: 400 });
        }

        if (typeof body.deliveryId === 'string' && token && this.deliveries.get(token)?.has(body.deliveryId)) {
            this.deliveries.get(token)?.delete(body.deliveryId);
            return Response.json({ isError: true, text: 'Browser result was cancelled' });
        }

        const tool = registration.tools.get(body.name);

        if (!tool) {
            return Response.json({ isError: true, text: `Unknown tool ${body.name}` });
        }

        try {
            const result = await tool.execute(
                body.arguments ?? {},
                AbortSignal.any([registration.signal, request.signal])
            );

            const text = resultText(result);
            const blocks = await resultContent(text, result, registration.imageCapable);
            if (registration.signal.aborted || request.signal.aborted) return new Response(null, { status: 499 });
            if (!resultIsCurrent(result)) throw new Error('Browser control was revoked');
            const acquire = resultDelivery(result);
            const deliveryId =
                typeof body.deliveryId === 'string' && /^[0-9a-f-]{36}$/.test(body.deliveryId)
                    ? body.deliveryId
                    : undefined;
            if (acquire && !deliveryId) throw new Error('Browser result requires a delivery ID');
            if (deliveryId && token && this.deliveries.get(token)?.has(deliveryId)) {
                this.deliveries.get(token)?.delete(deliveryId);
                throw new Error('Browser result was cancelled');
            }
            const release = acquire?.();
            if (acquire && !release) throw new Error('Browser control was revoked');
            let ticket: string | undefined;
            if (release && token) {
                ticket = deliveryId;
                const tickets = this.deliveries.get(token) ?? new Map<string, (() => void) | null>();
                if (tickets.size >= 256) {
                    release();
                    throw new Error('Too many browser deliveries');
                }
                tickets.set(ticket!, release);
                this.deliveries.set(token, tickets);
            }
            try {
                return Response.json({
                    isError: false,
                    text,
                    ...(blocks.length > 1 && { content: blocks }),
                    ...(ticket && { deliveryTicket: ticket }),
                });
            } catch (error) {
                if (ticket && token) this.deliveries.get(token)?.delete(ticket);
                release?.();
                throw error;
            }
        } catch (error) {
            return Response.json({ isError: true, text: errorMessage(error) });
        }
    }
}
