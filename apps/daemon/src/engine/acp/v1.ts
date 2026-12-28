import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk/unstable';

import { EngineFailure, errorMessage } from '../../errors';
import { inheritedEnv } from '../../process/env';
import { stderrOf } from '../process';
import { BRIDGE_SERVER_NAME } from './bridge';
import { answeredInTime, Channel, ProcessEnded, toWebReadable, watchEnd } from './connection';
import {
    advertisesSteering,
    applyChoices,
    booleanSpeedOption,
    isResumeWarning,
    keepTitle,
    prefaceOf,
    STEER_METHOD,
    steerByExtension,
    steerRequest,
    stopFailure,
} from './conversation';
import { classifyThrown, failureEvent, processEnded } from './failure';
import { UpdateMapper } from './mapper';
import { COMPACT_TOOL } from './mapper-core';
import { NativeImages } from './native-images';
import { promptImages } from './prompt-images';
import { PromptSuggestionWindow } from './promptSuggestions';
import { subagentTransport, V1Subagents } from './v1-subagents';

import type {
    ClientCapabilities,
    ClientConnection,
    ContentBlock,
    McpCapabilities,
    McpServer,
    NewSessionRequest,
    PromptResponse,
    SessionCapabilities,
    SessionConfigOption,
    SessionModeState,
    SessionUpdate,
} from '@agentclientprotocol/sdk/unstable';
import type { McpServerConfig } from '@clowdy/protocol';
import type { AgentFile } from '../../attachments/message';
import type { EngineEvent, EngineFork } from '../types';
import type { SelectOption, SteerRequest, SteerResponse } from './conversation';
import type { LayerHost, ProtocolLayer } from './layer';
import type { ResolvedAgent } from './registry';

/** JSON-RPC's "invalid params": what an agent answers to a value it does not take. */
const INVALID_PARAMS = -32602;

/** How long a fork may take once `initialize` returns (`host.deps.forkTimeoutMs` overrides). */
const FORK_TIMEOUT_MS = 120_000;

function acpMcpServers(
    bridgeServer: McpServer | undefined,
    configured: readonly McpServerConfig[] | undefined,
    mcpCapabilities: McpCapabilities | undefined
): McpServer[] {
    const servers: McpServer[] = bridgeServer ? [bridgeServer] : [];

    for (const server of configured ?? []) {
        if (!server.enabled || server.name.toLowerCase() === BRIDGE_SERVER_NAME) continue;

        if (server.transport === 'stdio') {
            if (!server.command) continue;
            servers.push({
                name: server.name,
                command: server.command,
                args: server.args ?? [],
                env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
            });
            continue;
        }

        if (!server.url) continue;
        const headers = Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value }));

        if (server.transport === 'http' && mcpCapabilities?.http) {
            servers.push({ type: 'http', name: server.name, url: server.url, headers });
        }
    }

    return servers;
}

/** What a session of this run is opened or forked with, as the agent's capabilities allow. */
function sessionRequest(
    {
        agent,
        options,
        openBridge,
        systemPromptInEnv,
    }: Pick<LayerHost, 'agent' | 'options' | 'openBridge' | 'systemPromptInEnv'>,
    capabilities: SessionCapabilities | undefined,
    mcpCapabilities?: McpCapabilities
): { shared: NewSessionRequest; supportsSystemPrompt: boolean } {
    const access = openBridge();
    const supportsSystemPrompt =
        Boolean(capabilities?.systemPrompt) || Boolean(agent.systemPromptMeta) || systemPromptInEnv;
    // Only an agent that advertises the field gets it: Grok's `session/resume` refuses a non-empty list. ACP lets the list change on a resume
    // while `cwd` stays, so a folder added between turns keeps the session. Not in `_meta.claudeCode.options` as well: Claude's adapter
    // would add the folders a second time.
    const directories = capabilities?.additionalDirectories ? (options.additionalDirectories ?? []) : [];
    const meta = {
        ...agent.sessionMeta,
        ...(options.systemPrompt && agent.systemPromptMeta?.(options.systemPrompt)),
    };

    return {
        supportsSystemPrompt,
        shared: {
            cwd: options.cwd,
            mcpServers: acpMcpServers(access?.server, options.mcpServers, mcpCapabilities),
            ...(directories.length > 0 && { additionalDirectories: directories }),
            ...((agent.sessionMeta || Object.keys(meta).length > 0) && { _meta: meta }),
            ...(capabilities?.systemPrompt &&
                options.systemPrompt && {
                    systemPrompt: { mode: 'append', content: [{ type: 'text', text: options.systemPrompt }] },
                }),
        },
    };
}

/** What the client tells an agent it can do in `initialize`. The probe sends the same, so it shows the options a run gets. */
export const clientCapabilities = (
    agent: Pick<ResolvedAgent, 'clientMeta' | 'elicitation'>,
    suggestions = false
): ClientCapabilities => ({
    ...(suggestions && { session: { promptSuggestions: {} } }),
    plan: {},
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    ...(agent.elicitation && { elicitation: { form: {} } }),
    ...(agent.clientMeta && { _meta: agent.clientMeta }),
});

type Item =
    | { kind: 'update'; sessionId: string; update: SessionUpdate }
    /** The agent named the file of an image it made (`NativeImageAdapter.report`). */
    | { kind: 'image'; params: unknown }
    | { kind: 'stop'; response: PromptResponse }
    | { kind: 'failed'; error: unknown }
    | { kind: 'exited' }
    | { kind: 'aborted' };

/**
 * Why an agent spoken to over ACP v1 cannot be forked: v1 has no fork that cuts a session at a message, and none of the agents that speak v1 is known to
 * have one of its own. Fork is a v2 feature of the adapters that offer it.
 */
export const noFork = (agent: string) =>
    new EngineFailure(
        `${agent} cannot fork a conversation: it is spoken to over ACP v1, which has no fork`,
        false,
        'invalid_request'
    );

/** The select options among an agent's, each with its choices (the members of its groups included) in one list. */
function selectsOf(options: SessionConfigOption[] | null | undefined): SelectOption[] {
    return (options ?? []).flatMap(option =>
        option.type === 'select'
            ? [
                  {
                      id: option.id,
                      category: option.category,
                      currentValue: option.currentValue,
                      choices: option.options.flatMap(choice => ('group' in choice ? choice.options : [choice])),
                  },
              ]
            : option.type === 'boolean'
              ? booleanSpeedOption(option.id, option.category, option.currentValue)
              : []
    );
}

/** Older ACP agents return model state outside the SDK's current session response type. */
function legacyModelsOf(
    response: unknown
): { current?: string; choices: { value: string; name: string }[] } | undefined {
    if (!response || typeof response !== 'object' || !('models' in response)) return undefined;
    const models = response.models;
    if (
        !models ||
        typeof models !== 'object' ||
        !('availableModels' in models) ||
        !Array.isArray(models.availableModels)
    )
        return undefined;
    const choices = models.availableModels.flatMap((row: unknown) => {
        if (!row || typeof row !== 'object' || !('modelId' in row) || typeof row.modelId !== 'string' || !row.modelId)
            return [];
        return [{ value: row.modelId, name: 'name' in row && typeof row.name === 'string' ? row.name : row.modelId }];
    });
    return {
        current:
            'currentModelId' in models && typeof models.currentModelId === 'string' ? models.currentModelId : undefined,
        choices,
    };
}

function isResumeWarningUpdate(update: SessionUpdate): boolean {
    return (
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text' &&
        isResumeWarning(update.content.text)
    );
}

/**
 * ACP version 1 (the stable protocol): `initialize`, `session/new`, `resume` or `load`, one `session/prompt` that is answered when the turn ends, and the
 * turn's `session/update` notifications in between. The SDK's `client()` carries it.
 */
export class V1Layer implements ProtocolLayer {
    private connection?: ClientConnection;
    private sessionId?: string;
    /** What the agent said in `initialize` about taking a steer, or `promptSteer` capability; unknown until it has answered. */
    private steerable?: boolean;
    private promptSteer = false;
    private handoverPrompt?: (prompt: ContentBlock[]) => Promise<boolean>;
    private imageCapable = false;
    /**
     * The agent said in `initialize` that it names sessions (`sessionCapabilities.title`) and this session is new: it takes a title from the client, and
     * may send one. A session that continues is named already.
     */
    naming = false;
    answered = false;
    private prediction = new PromptSuggestionWindow();

    get latePromptSuggestion() {
        return this.prediction.late;
    }

    constructor(private host: LayerHost) {}

    get canSteer(): boolean | undefined {
        return this.steerable;
    }

    /** Hands `text` to the turn in flight, through the steering extension; any answer but `injected` leaves the message to the runtime. */
    async steer(text: string, files: AgentFile[] = []): Promise<boolean> {
        const { host, connection, sessionId } = this;

        if (!this.steerable || !connection || !sessionId || host.signal.aborted) {
            return false;
        }

        try {
            const prompt = await promptImages(text, files, this.imageCapable);
            if (!host.promptRunning() || host.signal.aborted) return false;
            if (this.handoverPrompt) {
                return await this.handoverPrompt(prompt);
            }
            return await steerByExtension(
                () =>
                    connection.agent.request<SteerResponse, SteerRequest>(
                        STEER_METHOD,
                        steerRequest(sessionId, text, prompt)
                    ),
                { running: () => host.promptRunning(), aborted: () => host.signal.aborted }
            );
        } catch (error) {
            host.deps.log?.(`${host.agent.id} refused a steer: ${errorMessage(error)}`);

            return false;
        }
    }

    /** Copies `sessionId` through `session/fork` at `ref` (`_meta.jetbrains.air.fork`) when the v1 agent supports fork (`AgentSpec.fork`). */
    async fork(sessionId: string, ref: string): Promise<EngineFork> {
        const { host } = this;
        const { agent, proc, signal } = host;

        if (!agent.fork) {
            throw noFork(agent.name);
        }

        const context = { agent: agent.name, login: agent.login };
        const app = client({ name: 'clowdy' }).onNotification(methods.client.session.update, () => undefined);
        const connection = app.connect(
            ndJsonStream(
                Writable.toWeb(proc.child.stdin as Writable) as WritableStream<Uint8Array>,
                toWebReadable(proc.child.stdout as Readable)
            )
        );

        this.connection = connection;

        const request = watchEnd(proc, signal, () => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;

        try {
            const init = await answeredInTime(
                request(
                    connection.agent.request(methods.agent.initialize, {
                        protocolVersion: PROTOCOL_VERSION,
                        clientCapabilities: clientCapabilities(agent),
                        clientInfo: { name: 'clowdy', title: 'Clowdy', version: host.deps.clientVersion },
                    })
                ),
                host
            );

            if (init.protocolVersion !== PROTOCOL_VERSION) {
                throw new EngineFailure(
                    `${agent.name} speaks ACP version ${init.protocolVersion}; Clowdy speaks ${PROTOCOL_VERSION}.`,
                    false,
                    'invalid_request'
                );
            }

            const capabilities = init.agentCapabilities?.sessionCapabilities;

            if (!capabilities?.fork) {
                throw new EngineFailure(
                    `${agent.name} cannot fork a conversation: its adapter offers no session/fork`,
                    false,
                    'invalid_request'
                );
            }

            const timeoutMs = host.deps.forkTimeoutMs ?? FORK_TIMEOUT_MS;
            const slow = new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () =>
                        reject(
                            new EngineFailure(
                                `${agent.name} did not finish the fork in ${Math.max(1, Math.round(timeoutMs / 1000))} s`,
                                true,
                                'unknown'
                            )
                        ),
                    timeoutMs
                );
            });

            slow.catch(() => undefined);

            const { shared } = sessionRequest(host, capabilities, init.agentCapabilities?.mcpCapabilities);
            const forked = await Promise.race([
                request(
                    connection.agent.request(methods.agent.session.fork, {
                        sessionId,
                        ...shared,
                        _meta: { ...shared._meta, jetbrains: { air: { fork: { version: 1, messageId: ref } } } },
                    })
                ),
                slow,
            ]);

            await Promise.race([
                request(connection.agent.request(methods.agent.session.close, { sessionId: forked.sessionId })).catch(
                    () => undefined
                ),
                slow.catch(() => undefined),
            ]);

            return { sessionId: forked.sessionId };
        } catch (error) {
            if (error instanceof EngineFailure) {
                throw error;
            }

            if (signal.aborted) {
                throw new EngineFailure('The fork was cancelled', false, 'cancelled');
            }

            const { message, retryable, code } =
                error instanceof ProcessEnded
                    ? processEnded(context, `exit code ${proc.child.exitCode ?? 'unknown'}`, await stderrOf(proc))
                    : classifyThrown(error, context, await stderrOf(proc));

            throw new EngineFailure(message, retryable, code);
        } finally {
            clearTimeout(timer);
        }
    }

    cancel(): Promise<void> {
        const { connection, sessionId } = this;

        return connection && sessionId
            ? connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined)
            : Promise.resolve();
    }

    disconnect(): void {
        this.connection?.close();
    }

    /** The conversation with a running agent, from `initialize` to the last event of the turn. */
    async *run(): AsyncGenerator<EngineEvent> {
        const { host } = this;
        const { agent, proc, options, signal, deps } = host;
        const context = { agent: agent.name, login: agent.login };
        const channel = new Channel<Item>();
        let current: string | undefined;
        let replaying = false;
        const suggestions = Boolean(agent.promptSuggestions && options.promptSuggestions);
        let prompting = false;
        let reading = true;
        let children: V1Subagents | undefined;
        const childSessions = new Set<string>();
        const rawInput = toWebReadable(proc.child.stdout as Readable);
        const transport = agent.v1Subagents ? subagentTransport(rawInput, agent.v1Subagents, signal) : undefined;

        const app = client({ name: 'clowdy' })
            .onNotification(methods.client.session.update, ({ params }) => {
                let queued = false;
                try {
                    if (
                        !replaying &&
                        (params.sessionId === current || childSessions.has(params.sessionId)) &&
                        !isResumeWarningUpdate(params.update)
                    ) {
                        if (
                            params.sessionId === current &&
                            params.update.sessionUpdate === 'session_info_update' &&
                            typeof params.update.title === 'string'
                        ) {
                            host.offerTitle(params.update.title);
                        }

                        if (params.update.sessionUpdate === 'prompt_suggestions_update') {
                            if (params.sessionId === current && suggestions && prompting)
                                this.prediction.observe(params.update.suggestions);
                            return;
                        }
                        if (params.update.sessionUpdate === 'subagent_update') {
                            const notice = params.update._meta?.clowdyV1Subagent as
                                | { id?: unknown; state?: unknown }
                                | undefined;
                            if (notice?.state === 'running' && typeof notice.id === 'string')
                                childSessions.add(notice.id);
                        }
                        if (reading && (prompting || !transport)) {
                            channel.push({ kind: 'update', sessionId: params.sessionId, update: params.update });
                            queued = true;
                        }
                    }
                } finally {
                    transport?.routed(params.update, queued);
                }
            })
            .onRequest(methods.client.session.requestPermission, async ({ params, signal }) => {
                const optionId = await host.pickPermission(params, signal);

                return {
                    outcome: optionId === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId },
                };
            })
            .onRequest(methods.client.elicitation.create, async ({ params, signal }) => {
                try {
                    const answer = await host.pickQuestion(params, signal);
                    return answer === undefined
                        ? { action: 'cancel' }
                        : { action: 'accept', content: { clowdy_answer: answer } };
                } catch (error) {
                    throw RequestError.internalError(undefined, errorMessage(error));
                }
            });

        const report = agent.nativeImages?.report;

        if (report) {
            // The agent asks or only tells, as it likes; the params are read when their turn in the channel comes.
            const reported = ({ params }: { params: unknown }) => {
                if (reading && prompting) channel.push({ kind: 'image', params });

                return {};
            };

            app.onRequest(report.method, (params: unknown) => params, reported).onNotification(
                report.method,
                (params: unknown) => params,
                context => void reported(context)
            );
        }

        const input = transport?.input ?? rawInput;
        const output = Writable.toWeb(proc.child.stdin as Writable) as WritableStream<Uint8Array>;
        const connection = app.connect(ndJsonStream(output, input));

        this.connection = connection;

        // Either end of the process or the run also wakes the loop that waits for the agent's next word, so a cancelled session ends at once.
        const request = watchEnd(proc, signal, ending => channel.push({ kind: ending }));

        let activePromptSeq = 0;
        let nextPromptSeq = 0;
        const handovers = new Map<number, (accepted: boolean) => void>();
        const clearHandovers = (accepted = false) => {
            for (const resolve of handovers.values()) resolve(accepted);
            handovers.clear();
        };

        try {
            const init = await answeredInTime(
                request(
                    connection.agent.request(methods.agent.initialize, {
                        protocolVersion: PROTOCOL_VERSION,
                        clientCapabilities: clientCapabilities(agent, suggestions),
                        clientInfo: { name: 'clowdy', title: 'Clowdy', version: deps.clientVersion },
                    })
                ),
                host
            );

            if (init.protocolVersion !== PROTOCOL_VERSION) {
                yield {
                    type: 'error',
                    message: `${agent.name} speaks ACP version ${init.protocolVersion}; Clowdy speaks ${PROTOCOL_VERSION}.`,
                    code: 'invalid_request',
                };

                return;
            }

            const capabilities = init.agentCapabilities ?? {};
            this.imageCapable = capabilities.promptCapabilities?.image === true;
            host.setImageCapability(this.imageCapable);

            const extensionSteering = advertisesSteering(init);
            this.promptSteer = !extensionSteering && agent.promptSteer === true;
            this.steerable = extensionSteering || this.promptSteer;

            const { shared, supportsSystemPrompt } = sessionRequest(
                host,
                capabilities.sessionCapabilities,
                capabilities.mcpCapabilities
            );

            let configOptions: SessionConfigOption[] | null | undefined;
            let modes: SessionModeState | null | undefined;
            let legacyModels: ReturnType<typeof legacyModelsOf>;
            let resumed = false;

            if (options.resumeSessionId) {
                const id = options.resumeSessionId;

                try {
                    if (capabilities.sessionCapabilities?.resume) {
                        const response = await request(
                            connection.agent.request(methods.agent.session.resume, { sessionId: id, ...shared })
                        );
                        configOptions = response.configOptions;
                        modes = response.modes;
                        legacyModels = legacyModelsOf(response);
                        resumed = true;
                    } else if (capabilities.loadSession) {
                        // The agent replays the whole conversation as updates before it answers; none of it is news.
                        replaying = true;
                        current = id;

                        try {
                            const response = await request(
                                connection.agent.request(methods.agent.session.load, { sessionId: id, ...shared })
                            );
                            configOptions = response.configOptions;
                            modes = response.modes;
                            legacyModels = legacyModelsOf(response);
                        } finally {
                            replaying = false;
                        }

                        resumed = true;
                    }
                } catch (error) {
                    if (signal.aborted || error instanceof ProcessEnded) {
                        throw error;
                    }

                    console.warn(
                        `[clowdy] ${agent.name} could not continue session ${id}; starting a new one: ${errorMessage(error)}`
                    );
                }

                if (resumed) {
                    current = id;
                }
            }

            if (!resumed) {
                const created = await request(connection.agent.request(methods.agent.session.new, shared));

                current = created.sessionId;
                configOptions = created.configOptions;
                modes = created.modes;
                legacyModels = legacyModelsOf(created);
                deps.costs.set(created.sessionId, 0);
            }

            const id = current as string;

            this.naming = Boolean(capabilities.sessionCapabilities?.title) && !resumed;
            this.sessionId = id;
            yield { type: 'session', sessionId: id };

            let selections = selectsOf(configOptions);
            const strictModel = options.strictModel || agent.strictModelSelection;
            // A resumed session that lists no models cannot show which model it runs: where the run holds the agent to the model it names, that model is set and the answer must show it.
            if (
                strictModel &&
                resumed &&
                options.model &&
                agent.resumeModelConfigId &&
                !selections.some(option => option.category === 'model') &&
                !legacyModels?.choices.length
            ) {
                // An acknowledgement alone is not proof: Copilot has accepted unknown values without changing its model.
                const answer = await request(
                    connection.agent.request(methods.agent.session.setConfigOption, {
                        sessionId: id,
                        configId: agent.resumeModelConfigId,
                        value: options.model,
                    })
                ).catch((error: unknown) => {
                    if (error instanceof RequestError && error.code === INVALID_PARAMS) return undefined;
                    throw error;
                });
                const returned = selectsOf(answer?.configOptions);
                const model = returned.find(
                    option => option.id === agent.resumeModelConfigId && option.category === 'model'
                );
                const wanted = options.model.toLowerCase();
                // The option is on the model, and that model is one of its own choices (an agent that takes any value shows it as current without listing it).
                if (
                    !model?.choices.some(
                        choice => choice.value === model.currentValue && choice.value.toLowerCase() === wanted
                    )
                ) {
                    throw new Error(`${agent.name} does not offer the selected model "${options.model}"`);
                }
                // Use the returned permissions and effort options too, preserving any unchanged options omitted from the reply.
                selections = [...returned, ...selections.filter(option => !returned.some(row => row.id === option.id))];
            }

            let legacyModel = legacyModels?.current;
            const model = await applyChoices({
                agent: agent.name,
                options: selections,
                model: options.model,
                strictModel,
                effort: options.effort,
                fast: options.fast,
                mode: agent.permission.mode,
                strictMode: agent.permission.strictMode,
                set: async ({ configId, value, boolean }) => {
                    const answer = await request(
                        connection.agent.request(methods.agent.session.setConfigOption, {
                            sessionId: id,
                            configId,
                            ...(boolean ? { type: 'boolean' as const, value: value === 'true' } : { value }),
                        })
                    );

                    return answer.configOptions ? selectsOf(answer.configOptions) : undefined;
                },
                setLegacyMode: async wanted => {
                    const match = modes?.availableModes.find(mode => mode.id === wanted);
                    if (!match) return false;
                    if (modes?.currentModeId !== match.id) {
                        await request(
                            connection.agent.request(methods.agent.session.setMode, { sessionId: id, modeId: match.id })
                        );
                    }
                    return true;
                },
                setLegacyModel: async wanted => {
                    const lower = wanted.toLowerCase();
                    const match =
                        legacyModels?.choices.find(choice => choice.value.toLowerCase() === lower) ??
                        legacyModels?.choices.find(choice => choice.name.toLowerCase() === lower);
                    if (!match) return false;
                    if (legacyModels?.current !== match.value) {
                        await request(
                            connection.agent.request('session/set_model', { sessionId: id, modelId: match.value })
                        );
                    }
                    legacyModel = match.value;
                    return true;
                },
            });

            await keepTitle({ agent: agent.name, signal, title: options.title, naming: this.naming }, keep =>
                request(connection.agent.request(methods.agent.session.setTitle, { sessionId: id, title: keep }))
            );

            // An agent that was to continue a conversation and starts a new one has not seen it: it is told what it said, so the work is not lost.
            const record = (options.resumeSessionId || options.reconstruct) && !resumed ? host.record() : undefined;

            const preface = prefaceOf({
                systemPrompt: options.systemPrompt,
                refreshSystemPrompt: options.refreshSystemPrompt,
                supportsSystemPrompt,
                resumed,
                record,
            });

            const mapper = new UpdateMapper({
                model: model ?? (selections.some(option => option.category === 'model') ? undefined : legacyModel),
                toolNames: options.tools.map(tool => tool.name),
                initialWorkPlan: options.initialWorkPlan,
                getWorkPlan: options.getWorkPlan,
                costBefore: deps.costs.get(id),
                fork: agent.fork,
                log: deps.log,
                compactWindow: await host.compactWindow,
            });

            if (agent.v1Subagents)
                children = new V1Subagents(mapper, { toolNames: options.tools.map(tool => tool.name), log: deps.log });

            const watchPrompt = (seq: number, promise: Promise<PromptResponse>) => {
                void promise.then(
                    response => {
                        const resolve = handovers.get(seq);
                        handovers.delete(seq);
                        // When a steer prompt already replaced `seq`, the agent resolves `seq` immediately (`end_turn`) to transfer turn completion.
                        if (seq < activePromptSeq) {
                            resolve?.(response.stopReason === 'end_turn');
                            return;
                        }
                        activePromptSeq = 0;
                        clearHandovers(response.stopReason === 'end_turn');
                        channel.push({ kind: 'stop', response });
                    },
                    error => {
                        const resolve = handovers.get(seq);
                        handovers.delete(seq);
                        if (seq < activePromptSeq) {
                            resolve?.(false);
                            return;
                        }
                        activePromptSeq = 0;
                        clearHandovers();
                        channel.push({ kind: 'failed', error });
                    }
                );
            };
            if (this.promptSteer) {
                this.handoverPrompt = steerPrompt => {
                    if (!activePromptSeq || signal.aborted) return Promise.resolve(false);
                    const prevSeq = activePromptSeq;
                    const seq = ++nextPromptSeq;
                    activePromptSeq = seq;
                    const handedOver = new Promise<boolean>(resolve => {
                        handovers.set(prevSeq, resolve);
                    });
                    const promise = connection.agent.request(methods.agent.session.prompt, {
                        sessionId: id,
                        prompt: steerPrompt,
                    });
                    watchPrompt(seq, promise);
                    return Promise.race([
                        handedOver,
                        promise.then(
                            response => response.stopReason === 'end_turn',
                            () => false
                        ),
                    ]);
                };
            }

            const images = agent.nativeImages
                ? await NativeImages.open(agent.nativeImages, {
                      env: { ...inheritedEnv(deps.env), ...agent.env },
                      cwd: options.cwd,
                      sessionId: id,
                  })
                : undefined;
            const shown = (event: EngineEvent) => images?.event(event) ?? event;

            prompting = true;
            const prompt: ContentBlock[] = await promptImages(
                `${preface}${options.prompt}`,
                options.files ?? [],
                this.imageCapable
            );
            if (signal.aborted) return;
            activePromptSeq = ++nextPromptSeq;
            watchPrompt(
                activePromptSeq,
                connection.agent.request(methods.agent.session.prompt, {
                    sessionId: id,
                    prompt,
                })
            );
            host.promptIs('running');

            const isCompactPrompt = agent.compact !== undefined && options.prompt === agent.compact;
            let sawCompact = false;
            let sawOutput = false;
            let lastUsed: number | undefined;
            let autoCount = 0;

            const observe = (event: EngineEvent): EngineEvent | undefined => {
                if (event.type === 'tool') {
                    if (event.name === COMPACT_TOOL) sawCompact = true;
                    sawOutput = true;
                } else if ((event.type === 'text' || event.type === 'thought') && event.delta !== '') {
                    sawOutput = true;
                } else if (event.type === 'context') {
                    const previous = lastUsed;
                    lastUsed = event.used;
                    if (
                        !isCompactPrompt &&
                        !sawCompact &&
                        previous !== undefined &&
                        previous >= 50_000 &&
                        event.used > 0 &&
                        event.used * 2 < previous
                    ) {
                        return {
                            type: 'tool',
                            toolCallId: `compact-auto-${id}-${++autoCount}`,
                            name: COMPACT_TOOL,
                            input: {},
                            state: 'done',
                            output: JSON.stringify({ preTokens: previous, postTokens: event.used }),
                        };
                    }
                }
                return undefined;
            };

            for (;;) {
                const item = await channel.next();

                if (signal.aborted || item.kind === 'aborted') {
                    return;
                }

                if (item.kind === 'update') {
                    transport?.consumed(item.update);
                    if (children && (item.sessionId !== id || item.update.sessionUpdate === 'subagent_update')) {
                        for (const event of children.update(item.sessionId, item.update, id)) yield shown(event);
                    } else {
                        for (const event of mapper.update(item.update)) {
                            yield shown(event);
                            const auto = observe(event);
                            if (auto) yield auto;
                        }
                    }
                    if (images) yield* await images.look();
                    continue;
                }

                if (item.kind === 'image') {
                    if (images) yield* await images.report(item.params);
                    continue;
                }

                for (const event of children?.finish() ?? []) yield shown(event);
                if (images && (item.kind === 'stop' || item.kind === 'failed')) yield* await images.finish();

                // Whatever ended it, the prompt takes no steer any more.
                host.promptIs('over');

                if (item.kind === 'exited') {
                    yield failureEvent(
                        processEnded(context, `exit code ${proc.child.exitCode ?? 'unknown'}`, await stderrOf(proc))
                    );

                    return;
                }

                if (item.kind === 'failed') {
                    yield* mapper.close();
                    yield failureEvent(classifyThrown(item.error, context, await stderrOf(proc)));

                    return;
                }

                if (item.kind !== 'stop') return;

                for (const event of mapper.stop(item.response)) {
                    yield event;
                    const auto = observe(event);
                    if (auto) yield auto;
                }

                if (mapper.cost !== undefined) {
                    deps.costs.set(id, mapper.cost);
                }

                const failure = stopFailure(item.response.stopReason, agent.name) ?? mapper.failure;

                if (!failure && isCompactPrompt && !sawCompact && !sawOutput && !signal.aborted) {
                    yield {
                        type: 'tool',
                        toolCallId: `compact-${id}`,
                        name: COMPACT_TOOL,
                        input: {},
                        state: 'done',
                    };
                }

                this.answered = !failure;
                const prediction =
                    !failure && item.response.stopReason === 'end_turn' && suggestions
                        ? this.prediction.completed()
                        : {};
                if (!signal.aborted) yield failure ?? { type: 'done', result: mapper.result(), ...prediction };

                return;
            }
        } catch (error) {
            if (signal.aborted) {
                return;
            }

            if (error instanceof ProcessEnded) {
                yield failureEvent(
                    processEnded(context, `exit code ${proc.child.exitCode ?? 'unknown'}`, await stderrOf(proc))
                );

                return;
            }

            yield failureEvent(classifyThrown(error, context, await stderrOf(proc)));
        } finally {
            reading = false;
            this.handoverPrompt = undefined;
            activePromptSeq = 0;
            clearHandovers();
        }
    }
}
