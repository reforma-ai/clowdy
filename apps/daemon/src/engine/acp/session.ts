import { EngineFailure, errorMessage } from '../../errors';
import { inheritedEnv } from '../../process/env';
import { readClaudeCompactWindow } from '../../providers/claude/compact-window';
import { spawnInOwnGroup } from '../process';
import { MCP_ENTRY } from './bridge';
import { buildAgentEnv, withCli, withRtk } from './env';
import { classifyThrown, failureEvent } from './failure';
import { wait } from './layer';
import { classify, isSafeClowdyCommand, optionFor } from './permission';
import { systemPromptFile } from './system-prompt-file';
import { noFork, V1Layer } from './v1';
import { V2Layer } from './v2';

import type { AgentFile } from '../../attachments/message';
import type { Shim } from '../../cli/shim';
import type { AgentIsolationRunner } from '../agentIsolation';
import type { AgentProcess } from '../process';
import type {
    EngineEvent,
    EngineFork,
    EngineSession,
    EngineStartOptions,
    NativeToolDeny,
    RoleContextChoice,
} from '../types';
import type { BridgeAccess, ToolBridge } from './bridge';
import type { AgentProtocol } from './catalog';
import type { LayerHost, PromptState, ProtocolLayer } from './layer';
import type { PermissionParams } from './permission';
import type { AgentRegistry, ResolvedAgent } from './registry';

/** How long `close()` waits for the agent's process to be gone. */
const CLOSE_WAIT_MS = 10_000;

/**
 * How long an agent that has not named its session by the end of the turn keeps running for the name. Codex names a session after the turn is over,
 * about five seconds on, with a call to a small model.
 */
const TITLE_WAIT_MS = 10_000;

/** After `session/cancel` and a closed input, the agent has this long to leave by itself before its group is stopped. */
const CANCEL_GRACE_MS = 1000;

type Env = Record<string, string | undefined>;

export interface SessionDeps {
    agentId: string;
    registry: AgentRegistry;
    bridge: ToolBridge;
    /**
     * Where the `clowdy` command is (`installShim`). A session whose tools include shell commands gives its agent process the command's folder first on
     * `PATH` and the variables it reaches the daemon with; without a shim the agent gets neither.
     */
    shim?: Shim;
    isolation?: AgentIsolationRunner;
    /** The daemon's own environment, which the agent's is built from. */
    env: Env;
    /** The daemon's data directory: where the file with the system prompt of an agent that reads it from its configuration is written (`AgentSpec.systemPromptEnv`). Without it such an agent gets the prompt in front of the first message. */
    dataDir?: string;
    /** The session's cumulative cost in USD as of its last prompt, kept in memory per session id (the agent reports totals). */
    costs: Map<string, number>;
    clientVersion: string;
    /**
     * The agents that were asked for ACP v2 and answered with version 1 or refused the handshake, by launch (`launchKey`): they are spoken to in v1 from
     * then on, for the life of the daemon. The engine owns it, so every session of an agent shares what the first one learned.
     */
    downgraded: Set<string>;
    /** How long to wait for the agent's answer to `initialize`; two minutes by default. */
    initializeTimeoutMs?: number;
    /** How long a fork may take once the agent has answered `initialize`; two minutes by default. */
    forkTimeoutMs?: number;
    /** How long an agent that has not named its session by the end of the turn keeps running for the name; ten seconds by default. */
    titleWaitMs?: number;
    /** How long a session with nothing open waits for the agent to begin a turn before it ends (`BACKGROUND_HANDOFF_MS`, two seconds by default). */
    backgroundHandoffMs?: number;
    /** The same when the agent owes the report of work that just ended (`BACKGROUND_REPORT_MS`, twenty seconds by default; `backgroundHandoffMs` when only that is set). */
    backgroundReportMs?: number;
    log?: (line: string) => void;
    /** Override process creation for lifecycle tests. */
    spawn?: typeof spawnInOwnGroup;
}

/** The layer that speaks each protocol. */
const LAYERS: Record<AgentProtocol, new (host: LayerHost) => ProtocolLayer> = {
    v1: V1Layer,
    v2: V2Layer,
};

/**
 * What tells one program of an agent from another, for the memory of which ones speak v1 only: the program it drives and the command with its
 * arguments, which carry an adapter's pinned version, so a new pin is tried on v2 again.
 */
const launchKey = (agent: ResolvedAgent): string => [agent.program, agent.command, ...agent.args].join('\0');

/**
 * The agent as this session opens it with a delegated role's context choice (`EngineStartOptions.roleContext`) applied to its environment and session
 * options, or the reason the session cannot start. The role's policy applies each part the agent declares (`AgentSpec.roleContext`) and skips the
 * others, so an agent without them keeps its usual context. A legacy choice saved for one agent is refused on another agent, or on one that cannot
 * apply a part it names. `daemonEnv` is the environment the agent's own is laid over, for what the agent reads from both.
 */
export function withRoleContext(
    agent: ResolvedAgent,
    choice: RoleContextChoice | undefined,
    daemonEnv: Readonly<Record<string, string | undefined>>
): { agent: ResolvedAgent } | { refused: string } {
    if (!choice) return { agent };
    const legacy = choice.context;
    const legacySkills = legacy?.skillCatalog === false;
    const legacyServers = Array.isArray(legacy?.mcpServers) ? legacy.mcpServers : undefined;
    const adapter = agent.roleContext;
    if (legacySkills || legacyServers) {
        const refused = (what: string) => ({
            refused: `${agent.name} cannot ${what} as this chat's role sets, so the turn was not started`,
        });
        if (choice.agent !== agent.id || !adapter) return refused('apply the context choices');
        if (legacySkills && !adapter.skillCatalog) return refused('leave its skill list out');
        if (legacyServers && !adapter.mcpServers) return refused('choose its MCP servers');
        if (legacyServers?.length && adapter.mcpServers === 'none') return refused('keep only some of its MCP servers');
    }
    if (!adapter) return { agent };
    const leavesSkills = legacySkills || (choice.policy?.skillCatalog === false && !!adapter.skillCatalog);
    // Leaving the optional servers out keeps none of them, whatever a legacy selection kept.
    const mcpServers = choice.policy?.mcpServers === false && adapter.mcpServers ? [] : legacyServers;
    if (!leavesSkills && !mcpServers) return { agent };
    const applied = adapter.apply(
        { env: agent.env, ...(agent.sessionMeta && { sessionMeta: agent.sessionMeta }) },
        { ...(leavesSkills && { skillCatalog: false }), ...(mcpServers && { mcpServers }) },
        { ...inheritedEnv(daemonEnv), ...agent.env }
    );
    if ('refused' in applied) return { refused: applied.refused };
    return { agent: { ...agent, env: applied.env, sessionMeta: applied.sessionMeta } };
}

/**
 * The agent as this session opens it: with the run's denial of the agent's own tools (`EngineStartOptions.nativeToolDeny`) in its session options, or
 * the reason the session cannot start when the agent is not the one whose tools are named or has no way to remove them. Never started with them.
 */
export function withNativeToolDeny(
    agent: ResolvedAgent,
    deny: NativeToolDeny | undefined
): { agent: ResolvedAgent } | { refused: string } {
    if (!deny?.tools.length) return { agent };
    if (deny.agent !== agent.id || !agent.denyNativeTools) {
        return {
            refused: `${agent.name} cannot apply the restriction of its own tools that this chat's role sets, so the turn was not started`,
        };
    }
    return { agent: { ...agent, sessionMeta: agent.denyNativeTools(agent.sessionMeta, deny.tools) } };
}

/**
 * One agent process driven over ACP for one turn of a run: one `session/prompt`, and `done` when the agent's turn ends. A message the person writes
 * meanwhile reaches the turn only as a steer (`steer`), when the agent can take one; the runtime keeps any other for the next turn. The session owns
 * the process and what every protocol shares; the conversation is a layer for the agent's protocol (`layer.ts`).
 *
 * A session outlives its turn in two ways. A layer whose agent has background work open keeps its iterator going (the process stays recorded on the
 * run for the whole wait), reads the turns the agent starts on its own, and takes `send`; the layer ends when nothing is open, and with it the process.
 * After that, a completed session may retain its transport briefly for a late title or prompt suggestion (`linger`), unrecorded.
 */
export class AcpSession implements EngineSession {
    retainIdle(): boolean {
        if (this.deps.agentId !== 'claude' || !(this.layer instanceof V2Layer) || this.signal.aborted) return false;
        this.layer.retainIdle();
        return true;
    }
    private closing = new AbortController();
    private signal: AbortSignal;
    private exited: Promise<void> = Promise.resolve();
    private launching?: Promise<AgentProcess | undefined>;
    private stopLinger = new AbortController();
    private layer?: ProtocolLayer;
    /** The agent the session resolved, once it has. */
    private agent?: ResolvedAgent;
    private access?: BridgeAccess;
    private prompt: PromptState = 'before';
    /** The session is over for good: its process is to be stopped or gone, and no turn will begin. Until then a layer may open the prompt again with each turn. */
    private finished = false;
    /** Wake the steers that wait for the prompt to be with the agent (or for the session to end before it is). */
    private promptWaiters: (() => void)[] = [];
    /** The runtime took a title the agent gave. */
    private titled = false;
    /** The runtime was told that no title came (`SessionTitle.onSettled`). */
    private settled = false;
    /** The system prompt is in the environment of the process that was started last (`AgentSpec.systemPromptEnv`). */
    private systemPromptInEnv = false;
    private systemPromptPath?: string;
    private includesAdditionalDirectory?: (path: string) => boolean;
    private tookTitle: () => void = () => undefined;
    private titleTaken = new Promise<void>(resolve => {
        this.tookTitle = resolve;
    });
    /** The turn is over and the agent runs on for optional metadata; `close()` does not wait for it. */
    private lingering = false;

    constructor(
        private options: EngineStartOptions,
        private deps: SessionDeps
    ) {
        this.signal = AbortSignal.any([options.signal, this.closing.signal]);
    }

    /**
     * Hands `text` to the turn in flight. A steer that comes while the agent is still starting waits until the prompt is with it, since a steer is only
     * taken by a turn that runs; an agent that did not say it can steer, a prompt that is over, or an answer that is not `injected` leaves the message to
     * the runtime, which keeps it for the next turn.
     */
    async steer(text: string, files?: AgentFile[]): Promise<boolean> {
        if (this.prompt === 'before') {
            await new Promise<void>(resolve => this.promptWaiters.push(resolve));
        }

        const { layer } = this;

        if (this.prompt !== 'running' || !layer || this.signal.aborted) {
            return false;
        }

        return layer.steer(text, files);
    }

    /**
     * Puts `text` to the live session as a prompt of its own, for an agent that keeps the session open while it has background work: its turn ended
     * (`done`) and the iterator is still being read. Answers whether the agent took it, and never waits for the iterator to be read; the session being
     * over (closed, cancelled, ended, or its process gone), or a layer that cannot, answers `false`, and the runtime resumes the conversation in a
     * session of its own instead. One `done` follows an accepted prompt.
     */
    async send(text: string, files?: AgentFile[]): Promise<boolean> {
        const { layer } = this;

        if (this.finished || this.signal.aborted || !layer?.send) {
            return false;
        }

        return layer.send(text, files);
    }

    /**
     * Asks the agent to end one sub-agent it announced, or one background command it lists, and leave everything else running. Answers whether the agent
     * took the request: a session that is over, a layer whose protocol has no such request (v1), and a sub-agent or command the layer does not know as open
     * answer `false`.
     */
    async stopItem(id: string): Promise<boolean> {
        const { layer } = this;

        if (this.finished || this.signal.aborted || !layer?.stopItem) {
            return false;
        }

        return layer.stopItem(id);
    }

    /**
     * Copies the agent's stored session `sessionId` up to the message `ref` into a new session, in place of a turn (`AgentEngine.fork`): the agent's process is
     * started the way a turn starts it (the pinned adapter, the same environment, the runtime's tools as a resume has them), shakes hands, forks, and is stopped
     * again. An agent spoken to over v1 is refused before any process starts. Rejects with an `EngineFailure`.
     */
    async fork(sessionId: string, ref: string): Promise<EngineFork> {
        const { registry, agentId } = this.deps;
        const resolution = await registry.resolve(
            agentId,
            this.options.permissionOverride,
            this.options.permissionPreset
        );

        if (!resolution.ok) {
            throw new EngineFailure(resolution.message, false, 'engine_missing');
        }

        const denied = this.restricted(resolution.agent);

        if ('refused' in denied) {
            throw new EngineFailure(denied.refused, false, 'invalid_request');
        }

        const { agent } = denied;
        const protocol: AgentProtocol =
            agent.protocol === 'v2' && !this.deps.downgraded.has(launchKey(agent)) ? 'v2' : 'v1';

        if (protocol === 'v1' && !(agent.protocol === 'v1' && agent.fork)) {
            throw noFork(agent.name);
        }

        this.agent = agent;

        let proc: AgentProcess | undefined;

        try {
            proc = await this.launch(agent);
        } catch (error) {
            this.access?.dispose();

            const { message, retryable, code } = classifyThrown(error, { agent: agent.name, login: agent.login });

            throw new EngineFailure(message, retryable, code);
        }

        if (!proc) {
            throw new EngineFailure('The fork was cancelled', false, 'cancelled');
        }

        const started = proc;
        const layer = this.startLayer(agent, started, protocol);
        const stop = () => started.stop();

        this.exited = started.exited;
        this.signal.addEventListener('abort', stop, { once: true });

        if (this.signal.aborted) {
            stop();
        }

        try {
            return await layer.fork(sessionId, ref);
        } finally {
            this.signal.removeEventListener('abort', stop);
            this.access?.dispose();
            started.stop();
            // Nothing of the fork stays running: the call ends when the process is gone.
            await Promise.race([started.exited, wait(CLOSE_WAIT_MS)]);
            layer.disconnect();
        }
    }

    /** Whether the agent leaves it to the runtime to tell it that background work ended (`AgentSpec.wakesOnBackgroundEnd`). */
    get wakesOnBackgroundEnd(): boolean {
        return this.agent?.wakesOnBackgroundEnd === true;
    }

    /** Whether the agent can take a steer at all: what its handshake said, and until then, or over v2, that it can. */
    get canSteer(): boolean {
        return this.layer?.canSteer ?? true;
    }

    /**
     * Moves the prompt along and wakes the steers that wait for it. A layer that keeps the session open opens the prompt again with each turn that
     * begins, so a steer finds the turn that runs now; a session that is over (`finish`) stays over.
     */
    private promptIs(state: Exclude<PromptState, 'before'>): void {
        if (this.finished) {
            return;
        }

        this.prompt = state;

        for (const wake of this.promptWaiters.splice(0)) {
            wake();
        }
    }

    /** The session is over for good, whatever ended it: no prompt will be with the agent again, and a steer that still waits for one waits for nothing. */
    private finish(): void {
        this.finished = true;
        this.prompt = 'over';

        for (const wake of this.promptWaiters.splice(0)) {
            wake();
        }
    }

    /** The conversation so far, when the runtime can tell it; a record that cannot be made leaves the turn as it is. */
    private record(): string | undefined {
        try {
            return this.options.history?.();
        } catch (error) {
            console.warn(
                `[clowdy] could not write down the earlier conversation for a new session: ${errorMessage(error)}`
            );

            return undefined;
        }
    }

    /** Stops the session and waits until its process is gone, except one retained briefly for optional metadata. */
    async close(options?: { ensureStopped?: boolean }): Promise<void> {
        const launching = this.launching;
        this.closing.abort();
        this.finish();
        // The token is useless once the session is over, even when nobody reads the generator to its end.
        this.access?.dispose();

        if (this.lingering && !options?.ensureStopped) {
            return;
        }

        if (options?.ensureStopped) this.stopLinger.abort();

        const waitForExit = async () => {
            const started = await launching?.catch(() => undefined);
            await (started?.exited ?? this.exited);
            return true;
        };
        const exited = await Promise.race([waitForExit(), wait(CLOSE_WAIT_MS).then(() => false)]);

        if (!exited) {
            throw new Error('The agent did not exit after it was stopped');
        }
    }

    /** Passes a title the agent gave to the runtime, which says whether it took it; the first one it takes ends the wait for a title. */
    private offerTitle(text: string): void {
        const { title } = this.options;

        if (!title || !('onTitle' in title) || this.titled) {
            return;
        }

        try {
            if (title.onTitle(text)) {
                this.titled = true;
                this.tookTitle();
            }
        } catch (error) {
            console.warn(`[clowdy] the title ${JSON.stringify(text)} was not taken: ${errorMessage(error)}`);
        }
    }

    /** Whether a turn that is over leaves the agent running: the runtime wants a title, the agent names this new session and has not yet. */
    private awaitsTitle(): boolean {
        const { layer } = this;
        const { title } = this.options;

        return Boolean(layer?.answered && layer.naming && !this.titled && title && 'onTitle' in title);
    }

    /** Keep the completed transport only for optional metadata. Neither the iterator nor close waits for it. */
    private async linger(proc: AgentProcess): Promise<void> {
        const { signal } = this.options;
        const lingerSignal = AbortSignal.any([signal, this.stopLinger.signal]);
        let onAbort: () => void = () => undefined;
        const cancelled = new Promise<void>(resolve => {
            onAbort = resolve;
            if (lingerSignal.aborted) resolve();
            else lingerSignal.addEventListener('abort', onAbort, { once: true });
        });
        const prediction = this.layer?.latePromptSuggestion;
        const optional = [
            ...(this.awaitsTitle()
                ? [Promise.race([this.titleTaken, wait(this.deps.titleWaitMs ?? TITLE_WAIT_MS)])]
                : []),
            ...(prediction ? [prediction.result] : []),
        ];

        try {
            await Promise.race([Promise.all(optional), cancelled, proc.exited]);
        } finally {
            lingerSignal.removeEventListener('abort', onAbort);
            prediction?.close();
            proc.stop();

            if (!lingerSignal.aborted) this.settleTitle();
        }
    }

    /** Tells the runtime, once, that the turn and the wait for a title are over and it took none: it may name the chat another way. */
    private settleTitle(): void {
        const { title } = this.options;

        if (this.settled || this.titled || !title || !('onTitle' in title)) {
            return;
        }

        this.settled = true;

        try {
            title.onSettled?.();
        } catch (error) {
            console.warn(`[clowdy] the end of the wait for a title was not taken: ${errorMessage(error)}`);
        }
    }

    [Symbol.asyncIterator](): AsyncIterator<EngineEvent> {
        return this.run();
    }

    private async *run(): AsyncGenerator<EngineEvent> {
        try {
            yield* this.drive();
        } finally {
            // However the session ended, a steer that still waits for the prompt waits for nothing.
            this.finish();
        }
    }

    private async *drive(): AsyncGenerator<EngineEvent> {
        if (this.signal.aborted) {
            return;
        }

        const { registry, agentId } = this.deps;
        const resolution = await registry.resolve(
            agentId,
            this.options.permissionOverride,
            this.options.permissionPreset
        );

        if (!resolution.ok) {
            yield { type: 'error', message: resolution.message, code: 'engine_missing' };

            return;
        }

        const denied = this.restricted(resolution.agent);

        if ('refused' in denied) {
            yield { type: 'error', message: denied.refused, code: 'invalid_request' };

            return;
        }

        const { agent } = denied;

        this.agent = agent;

        const key = launchKey(agent);
        let protocol: AgentProtocol = agent.protocol === 'v2' && !this.deps.downgraded.has(key) ? 'v2' : 'v1';

        // An agent asked for v2 that answers with version 1, or refuses the handshake, is started again on v1, once, and remembered. The attempt that
        // found out told the runtime nothing but its process, which the next attempt's replaces.
        for (;;) {
            const next = yield* this.attempt(agent, protocol);

            if (next === undefined || this.signal.aborted) {
                return;
            }

            this.deps.downgraded.add(key);
            protocol = next;
        }
    }

    /** The agent with what the run takes away from it: the denial of its own tools, then the role's context choice. */
    private restricted(agent: ResolvedAgent): { agent: ResolvedAgent } | { refused: string } {
        const denied = withNativeToolDeny(agent, this.options.nativeToolDeny);
        return 'refused' in denied ? denied : withRoleContext(denied.agent, this.options.roleContext, this.deps.env);
    }

    /**
     * Starts the agent's process for this session: looks for the program, registers the runtime's tools with the bridge (the credential of this access goes
     * into the agent's shell), and spawns it in a group of its own. Gives back `undefined` when the session was cancelled while the program was looked for,
     * which can take a while the first time. Each start has an access of its own, so the process of a start that is over keeps none.
     */
    private async launch(agent: ResolvedAgent): Promise<AgentProcess | undefined> {
        const path = await this.deps.registry.pathFor(agent.id);

        if (this.signal.aborted) {
            return undefined;
        }

        this.access?.dispose();
        this.access =
            this.options.tools.length > 0
                ? this.deps.bridge.register(this.options.tools, this.signal, agent.elicitation)
                : undefined;

        const full = withCli(
            buildAgentEnv({ daemonEnv: this.deps.env, path, set: { ...this.options.env, ...agent.env } }),
            this.access?.cli,
            this.deps.shim,
            agent.id
        );
        const questionEnv = agent.withoutQuestionTool?.(full);
        const env = withRtk({ ...full, ...questionEnv }, this.deps.env.CLOWDY_RTK);
        const prepared = await this.withSystemPrompt(agent, env);
        const spawn = this.deps.spawn ?? spawnInOwnGroup;
        const spec = {
            command: agent.command,
            args: agent.args,
            cwd: this.options.cwd,
            env: prepared,
        };
        if (!this.deps.isolation) return spawn(spec);

        const result = await this.deps.isolation.launch(
            spec,
            {
                agentId: agent.id,
                program: agent.program,
                adapterPackage: agent.adapterPackage,
                explicitEnvironment: {
                    ...agent.env,
                    ...questionEnv,
                    ...Object.fromEntries(Object.entries(prepared).filter(([key, value]) => value !== env[key])),
                },
                scope: this.options.isolationScope,
                bridgePort: this.access ? this.deps.bridge.port : undefined,
                readPaths: [
                    ...(this.access?.server ? [MCP_ENTRY] : []),
                    ...(this.systemPromptPath ? [this.systemPromptPath] : []),
                    ...(this.options.files ?? []).map(file => file.path),
                ],
                shim: this.access?.cli ? this.deps.shim : undefined,
                signal: this.signal,
            },
            spawn
        );
        this.includesAdditionalDirectory = result?.includes;
        return result?.process;
    }

    /**
     * The environment with the system prompt in the agent's own configuration, for an agent that reads it from there (`AgentSpec.systemPromptEnv`). The environment is that of
     * this process, so a session that is resumed in a new process has the prompt again. Left as it is when the agent has no such channel, there is nothing to say or nowhere to write it,
     * or the environment cannot carry it: the prompt then goes in front of the first message (`prefaceOf`).
     */
    private async withSystemPrompt(agent: ResolvedAgent, env: Record<string, string>): Promise<Record<string, string>> {
        const { systemPrompt } = this.options;
        const { dataDir } = this.deps;

        this.systemPromptInEnv = false;
        this.systemPromptPath = undefined;

        if (!agent.systemPromptEnv || !systemPrompt || !dataDir) {
            return env;
        }

        try {
            const path = await systemPromptFile(dataDir, systemPrompt);
            const added = agent.systemPromptEnv(path, env);

            if (!added) {
                return env;
            }

            this.systemPromptInEnv = true;
            this.systemPromptPath = path;

            return { ...env, ...added };
        } catch (error) {
            this.deps.log?.(`${agent.id} was not given its system prompt in its configuration: ${errorMessage(error)}`);

            return env;
        }
    }

    /** One start of the agent's process and its conversation. Gives back the protocol to start the agent on again, when the handshake showed it speaks another. */
    private async *attempt(
        agent: ResolvedAgent,
        protocol: AgentProtocol
    ): AsyncGenerator<EngineEvent, AgentProtocol | undefined> {
        let proc: AgentProcess;

        try {
            const launching = this.launch(agent);
            this.launching = launching;
            const started = await launching;
            this.launching = undefined;

            // Looking for the program can take a while (the first time it asks the login shell); a run cancelled meanwhile starts nothing.
            if (!started) {
                return;
            }

            proc = started;
        } catch (error) {
            this.access?.dispose();
            yield failureEvent(classifyThrown(error, { agent: agent.name, login: agent.login }));

            return;
        }

        this.exited = proc.exited;

        const layer = this.startLayer(agent, proc, protocol);
        let restart: AgentProtocol | undefined;
        let stopping = false;

        // Cancelled: tell the agent (the cancel has to be written before the input closes), let it leave by itself for a
        // moment, then stop its whole group.
        const stopAgent = () => {
            if (stopping) {
                return;
            }

            stopping = true;
            // The agent may leave by itself as soon as its input closes, and what it started in groups of their own would then belong to nobody.
            proc.watch();

            void layer
                .cancel()
                .then(() => {
                    proc.child.stdin?.end();

                    return Promise.race([proc.exited, wait(CANCEL_GRACE_MS)]);
                })
                .then(() => proc.stop());
        };

        this.signal.addEventListener('abort', stopAgent, { once: true });

        // Cancelled while the agent was starting, before there was anybody to hear it.
        if (this.signal.aborted) {
            stopAgent();
        }

        try {
            // Inside the `try`: a reader that stops here must not leave the process behind.
            yield {
                type: 'process',
                pid: proc.pid,
                ...(process.platform !== 'win32' && { pgid: proc.pid }),
                startedAt: Date.now(),
            };

            if (this.signal.aborted) {
                return;
            }

            yield* layer.run();
            restart = layer.restartOn;
        } finally {
            this.signal.removeEventListener('abort', stopAgent);
            this.access?.dispose();

            // A cancelled run is stopped by `stopAgent`, which gives the agent its moment first.
            if (!this.signal.aborted) {
                if (this.awaitsTitle() || layer.latePromptSuggestion) {
                    this.lingering = true;
                    void this.linger(proc);
                } else {
                    proc.stop();

                    // The next attempt, when there is one, is this turn's own.
                    if (!restart) this.settleTitle();
                }
            }

            void proc.exited.then(() => layer.disconnect());
        }

        // The next attempt starts when this process is gone, not beside it.
        if (restart) {
            await proc.exited;
        }

        return restart;
    }

    /** The layer for the agent's protocol, with what the session lends it. */
    private startLayer(agent: ResolvedAgent, proc: AgentProcess, protocol: AgentProtocol): ProtocolLayer {
        const { deps, signal } = this;
        const options = this.includesAdditionalDirectory
            ? {
                  ...this.options,
                  additionalDirectories: this.options.additionalDirectories?.filter(this.includesAdditionalDirectory),
              }
            : this.options;

        const layer = new LAYERS[protocol]({
            agent,
            proc,
            options,
            signal,
            deps,
            systemPromptInEnv: this.systemPromptInEnv,
            compactWindow:
                agent.id === 'claude'
                    ? readClaudeCompactWindow(options.cwd, { ...inheritedEnv(deps.env), ...agent.env })
                    : agent.contextLimit
                      ? Promise.resolve(() => agent.contextLimit)
                      : undefined,
            openBridge: () => this.access,
            setImageCapability: supported => this.access?.setImageCapability(supported),
            offerTitle: title => this.offerTitle(title),
            pickPermission: (request, withdrawn) => this.pickPermission(agent, request, withdrawn),
            pickQuestion: async (request, withdrawn) => {
                if (this.finished || this.lingering || signal.aborted || withdrawn.aborted) return undefined;
                const form = request as {
                    mode?: string;
                    requestedSchema?: { properties?: { clowdy_answer?: { description?: unknown } } };
                };
                const description = form.requestedSchema?.properties?.clowdy_answer?.description;
                const ask = options.tools.find(tool => tool.name === 'ask_user');
                if (form.mode !== 'form' || typeof description !== 'string') {
                    throw new Error('Could not show the question: invalid question request');
                }
                if (!ask) throw new Error('Could not show the question: the question tool is unavailable');
                try {
                    const result = await ask.execute(
                        JSON.parse(description),
                        AbortSignal.any([signal, withdrawn]),
                        false
                    );
                    const answer = (result as { answer?: unknown } | undefined)?.answer;
                    if (typeof answer !== 'string') throw new Error('the question returned no answer');
                    return this.access?.deferResult(result) ?? answer;
                } catch (error) {
                    if (signal.aborted || withdrawn.aborted) return undefined;
                    throw new Error(`Could not show the question: ${errorMessage(error)}`);
                }
            },
            promptIs: state => this.promptIs(state),
            promptRunning: () => this.prompt === 'running',
            record: () => this.record(),
        });

        this.layer = layer;

        return layer;
    }

    /**
     * What the agent is answered when it asks for permission, by the preset it runs on (`ResolvedAgent.permission.answer`). `allow` is answered with the
     * agent's one-time allow. `ask` has the request put to the person through the run (`EngineStartOptions.approve`) and is answered with the option of
     * what they decided; with no `approve` (an engine used without the run runtime) there is nobody to ask, so the request is refused. A request that
     * comes while the session is ending, or is withdrawn (by the end of the session, or by the agent: `withdrawn`), is answered with nothing, which the
     * layer turns into `cancelled`.
     */
    private async pickPermission(
        agent: ResolvedAgent,
        request: PermissionParams,
        withdrawn: AbortSignal
    ): Promise<string | undefined> {
        const { approve } = this.options;
        // A transport retained for title or prediction metadata is not a running turn.
        if (this.finished || this.lingering || this.signal.aborted || withdrawn.aborted) return undefined;
        // A provider can reject a request whose options the approval UI cannot represent faithfully.
        if (agent.cancelPermissionRequest?.(request)) return undefined;

        if (agent.permission.answer === 'allow') {
            return optionFor(request.options, 'allow_once');
        }

        const approval = classify(request);

        if (
            this.access?.cli &&
            this.deps.shim &&
            approval.subject.kind === 'command' &&
            isSafeClowdyCommand(approval.subject.command, this.deps.shim.command)
        ) {
            return optionFor(request.options, 'allow_once');
        }

        if (!approve) {
            return optionFor(request.options, 'reject');
        }

        const ended = AbortSignal.any([this.signal, withdrawn]);

        if (ended.aborted) {
            return undefined;
        }

        try {
            const decision = await approve(approval, ended);

            // Allow for session is Clowdy's own grant (`RunService.askApproval`), so the agent gets its one-time allow. Its own lasting option writes a rule that
            // outlives the run: Claude Code's goes to `.claude/settings.local.json` of the project, Codex's to `~/.codex/rules/default.rules` and holds for every project
            // (checked on 2026-11-22), which "for the session" does not promise. An agent with no one-time allow gets the lasting one, the only way to say yes.
            return decision && optionFor(request.options, decision === 'allow_always' ? 'allow_once' : decision);
        } catch (error) {
            console.warn(
                `[clowdy] a permission request of ${agent.name} was not put to the person: ${errorMessage(error)}`
            );

            return undefined;
        }
    }
}
