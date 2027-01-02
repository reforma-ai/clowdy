import { AcpSession } from './session';

import type { Shim } from '../../cli/shim';
import type { AgentIsolationRunner } from '../agentIsolation';
import type { AgentEngine, EngineFork, EngineForkOptions, EngineSession, EngineStartOptions } from '../types';
import type { ToolBridge } from './bridge';
import type { AgentRegistry } from './registry';
import type { SessionDeps } from './session';

export interface AcpEngineDeps {
    registry: AgentRegistry;
    bridge: ToolBridge;
    /** Where the `clowdy` command is; see `SessionDeps.shim`. */
    shim?: Shim;
    isolation?: AgentIsolationRunner;
    /** The environment agents are built from; the daemon's own by default. */
    env?: Record<string, string | undefined>;
    /** The daemon's data directory; see `SessionDeps.dataDir`. */
    dataDir?: string;
    clientVersion?: string;
    /** How long to wait for an agent's answer to `initialize`; see `SessionDeps`. */
    initializeTimeoutMs?: number;
    /** How long a fork may take once the agent has answered `initialize`; see `SessionDeps`. */
    forkTimeoutMs?: number;
    /** How long an agent that has not named its session by the end of the turn keeps running for the name; see `SessionDeps`. */
    titleWaitMs?: number;
    /** How long a session with nothing open waits for the agent to begin a turn before it ends; see `SessionDeps`. */
    backgroundHandoffMs?: number;
    /** How long it waits for the report of work that just ended; see `SessionDeps`. */
    backgroundReportMs?: number;
    debug?: boolean;
}

/** Runs one agent, by id, through ACP. The agent is found and started when a run starts, so one installed later works without a restart. */
export class AcpEngine implements AgentEngine {
    /** What each session has cost so far, by session id: agents report running totals, the runtime wants each turn's share. */
    private costs = new Map<string, number>();
    /** The launches that were asked for ACP v2 and speak v1; every session of this agent shares it (see `SessionDeps.downgraded`). */
    private downgraded = new Set<string>();

    constructor(
        readonly id: string,
        private deps: AcpEngineDeps
    ) {}

    /** The agent's catalog flag (`AgentSpec.fork`): read each time, since the registry is what knows an agent, and a custom one has none. */
    get canFork(): boolean {
        return this.deps.registry.canFork(this.id);
    }

    start(options: EngineStartOptions): EngineSession {
        return new AcpSession(options, this.sessionDeps());
    }

    /**
     * The session that does the job is no turn: it has no prompt of its own and runs no tool, and only the tools the new session is opened with reach it.
     * The copy is a session the agent counts the cost of from zero (checked on Claude Code: the first prompt of a fork reports its own cost as the session's
     * total, the source's cost is not carried over), so its baseline is seeded as `session/new` seeds one, and the first turn of a fork reports its cost.
     */
    async fork({
        sessionId,
        ref,
        cwd,
        additionalDirectories,
        isolationScope,
        systemPrompt,
        tools,
        mcpServers,
        nativeToolDeny,
        roleContext,
        permissionOverride,
        permissionPreset,
        signal,
    }: EngineForkOptions): Promise<EngineFork> {
        const session = new AcpSession(
            {
                cwd,
                additionalDirectories,
                isolationScope,
                prompt: '',
                systemPrompt,
                resumeSessionId: sessionId,
                tools: tools ?? [],
                mcpServers,
                nativeToolDeny,
                roleContext,
                permissionOverride,
                permissionPreset,
                signal: signal ?? new AbortController().signal,
            },
            this.sessionDeps()
        );
        const forked = await session.fork(sessionId, ref);

        this.costs.set(forked.sessionId, 0);

        return forked;
    }

    private sessionDeps(): SessionDeps {
        const { deps } = this;

        return {
            agentId: this.id,
            registry: deps.registry,
            bridge: deps.bridge,
            shim: deps.shim,
            isolation: deps.isolation,
            env: deps.env ?? process.env,
            dataDir: deps.dataDir,
            costs: this.costs,
            downgraded: this.downgraded,
            clientVersion: deps.clientVersion ?? '0.0.0',
            initializeTimeoutMs: deps.initializeTimeoutMs,
            forkTimeoutMs: deps.forkTimeoutMs,
            titleWaitMs: deps.titleWaitMs,
            backgroundHandoffMs: deps.backgroundHandoffMs,
            backgroundReportMs: deps.backgroundReportMs,
            log: deps.debug ? line => console.debug(`[clowdy] ${this.id}: ${line}`) : undefined,
        };
    }
}
