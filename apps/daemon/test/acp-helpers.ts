import { z } from 'zod';

import { ToolBridge } from '../src/engine/acp/bridge';
import { Discovery } from '../src/engine/acp/discovery';
import { AcpEngine } from '../src/engine/acp/engine';
import { AgentRegistry } from '../src/engine/acp/registry';

import type { Shim } from '../src/cli/shim';
import type { AgentProtocol } from '../src/engine/acp/catalog';
import type { ResolvedAgent } from '../src/engine/acp/registry';
import type { EngineEvent, EngineSession, EngineStartOptions, ToolDefinition } from '../src/engine/types';

export const FAKE_AGENT = new URL('./fake-acp-agent.ts', import.meta.url).pathname;
export const FAKE_AGENT_V2 = new URL('./fake-acp-agent-v2.ts', import.meta.url).pathname;

/** The protocols the engine speaks: scenarios both share run once for each. */
export const PROTOCOLS: AgentProtocol[] = ['v1', 'v2'];

/** A discovery that never starts a login shell: tests must not depend on the machine's own setup. */
export const quietDiscovery = (env: Record<string, string | undefined> = process.env) =>
    new Discovery({ env, loginPath: async () => undefined });

export interface Rig {
    engine: AcpEngine;
    registry: AgentRegistry;
    bridge: ToolBridge;
    /** Starts a session of the fake agent in `cwd`. */
    start(prompt: string, options?: Partial<EngineStartOptions>): { session: EngineSession; abort: AbortController };
    stop(): void;
}

export interface RigOptions {
    /** The protocol the agent is set to and the fake agent that speaks it: `v1` (the default) or `v2`. `args` may name another program to set to it. */
    protocol?: AgentProtocol;
    /** Exercise the MCP elicitation forwarding used by providers that support it. */
    elicitation?: boolean;
    /** Variables the fake agent starts with (its own knobs). */
    agentEnv?: Record<string, string>;
    /** The daemon's environment, from which the agent's is built. */
    env?: Record<string, string | undefined>;
    command?: string;
    args?: string[];
    initializeTimeoutMs?: number;
    /** How long a fork may take once the agent has answered `initialize`. */
    forkTimeoutMs?: number;
    /** How long an agent that has not named its session by the end of the turn keeps running for the name. */
    titleWaitMs?: number;
    /** How long a session with nothing open waits for the agent to begin a turn before it ends: short here, so a test does not wait the two seconds of a real session. */
    backgroundHandoffMs?: number;
    /** The same for the report of work that just ended; the guard above when left out, so a test does not wait the twenty seconds of a real session. */
    backgroundReportMs?: number;
    /** The agent starts no turn to report background work that ended (`AgentSpec.wakesOnBackgroundEnd`, Codex). */
    wakesOnBackgroundEnd?: boolean;
    /** The options an adapter reads, as the built-in catalog gives them to Claude Code. */
    sessionMeta?: Record<string, unknown>;
    /** The `_meta` that carries the system prompt, for an agent that takes it there (`AgentSpec.systemPromptMeta`, Antigravity). */
    systemPromptMeta?: ResolvedAgent['systemPromptMeta'];
    /** How the system prompt reaches an agent through its environment (`AgentSpec.systemPromptEnv`, OpenCode). */
    systemPromptEnv?: ResolvedAgent['systemPromptEnv'];
    /** The daemon's data directory, where the file of such a prompt is written. */
    dataDir?: string;
    /** What the agent is told it can do in `initialize`, as the built-in catalog gives it to Copilot. */
    clientMeta?: Record<string, unknown>;
    v1Subagents?: ResolvedAgent['v1Subagents'];
    nativeImages?: ResolvedAgent['nativeImages'];
    /** The agent supports `session/fork` on ACP (`AgentSpec.fork`, e.g. Antigravity on v1). */
    fork?: boolean;
    /** The permission preset the agent runs on (`ResolvedAgent.permission`): what its permission requests are answered with, and the mode sent. Without it the agent runs on Full access, and every request it makes is allowed. */
    permission?: ResolvedAgent['permission'];
    /** Where the `clowdy` command is, as `installShim` wrote it: a session with shell commands gives its agent the command. */
    shim?: Shim;
}

export function rig(options: RigOptions = {}): Rig {
    const env = options.env ?? process.env;
    const registry = new AgentRegistry({ discovery: quietDiscovery(env) });
    const bridge = new ToolBridge();

    const resolve = registry.resolve.bind(registry);

    registry.resolve = async id => {
        const found = await resolve(id);

        if (!found.ok) {
            return found;
        }

        // The registry gives the custom agent the generic pair's default, Full access, so every request is allowed; a test may name the preset to run on instead.
        return {
            ok: true,
            agent: {
                ...found.agent,
                ...(options.protocol && { protocol: options.protocol }),
                ...(options.elicitation && { elicitation: true }),
                ...(options.wakesOnBackgroundEnd && { wakesOnBackgroundEnd: true }),
                ...(options.sessionMeta && { sessionMeta: options.sessionMeta }),
                ...(options.systemPromptMeta && { systemPromptMeta: options.systemPromptMeta }),
                ...(options.systemPromptEnv && { systemPromptEnv: options.systemPromptEnv }),
                ...(options.clientMeta && { clientMeta: options.clientMeta }),
                ...(options.v1Subagents && { v1Subagents: options.v1Subagents }),
                ...(options.nativeImages && { nativeImages: options.nativeImages }),
                ...(options.fork && { fork: true }),
                ...(options.permission && { permission: options.permission }),
            },
        };
    };

    registry.add({
        id: 'fake-acp',
        name: 'Fake ACP',
        command: options.command ?? process.execPath,
        args: options.args ?? [options.protocol === 'v2' ? FAKE_AGENT_V2 : FAKE_AGENT],
        env: options.agentEnv,
    });

    const engine = new AcpEngine('fake-acp', {
        registry,
        bridge,
        shim: options.shim,
        env,
        dataDir: options.dataDir,
        initializeTimeoutMs: options.initializeTimeoutMs,
        forkTimeoutMs: options.forkTimeoutMs,
        titleWaitMs: options.titleWaitMs,
        backgroundHandoffMs: options.backgroundHandoffMs ?? 400,
        backgroundReportMs: options.backgroundReportMs,
    });

    return {
        engine,
        registry,
        bridge,
        start(prompt, overrides = {}) {
            const abort = new AbortController();
            const session = engine.start({ cwd: process.cwd(), prompt, tools: [], signal: abort.signal, ...overrides });

            return { session, abort };
        },
        stop: () => bridge.stop(),
    };
}

/** Reads a session's events to its end (`done`, `error`, or the end of the stream). */
export async function collect(session: EngineSession): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];

    for await (const event of session) {
        events.push(event);

        if (event.type === 'done' || event.type === 'error') {
            break;
        }
    }

    return events;
}

export const types = (events: EngineEvent[]) => events.map(event => event.type);

/** The text of every assistant message, joined. */
export const textOf = (events: EngineEvent[]): string =>
    events.flatMap(event => (event.type === 'text' ? [event.delta] : [])).join('');

export function tool(name: string, execute: ToolDefinition['execute']): ToolDefinition {
    return {
        name,
        description: `The ${name} tool`,
        inputSchema: { type: 'object', properties: {} },
        schema: z.object({}),
        execute,
    };
}

/** Whether a process with this id is still there. */
export function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

export async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await Bun.sleep(10);
    }
}
