import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
    COMMIT_MESSAGE_SETTING_ID,
    CONTEXT_LIMITS,
    DEFAULT_GLOBAL_PERMISSION,
    DEFAULT_IMAGE_GENERATION,
    followedPreset,
    GLOBAL_PERMISSION_PRESETS,
    PERMISSION_PRESET_NAMES,
    PERMISSION_PRESETS,
} from '@clowdy/protocol';

import { errorMessage } from '../../errors';
import { PROVIDERS } from '../../providers/builtin';
import { managedProgram } from '../../providers/maintenance';
import { chooseNode, privateNode, privateNodeDirs, withNodeFirst } from '../../providers/node-runtime';
import { clientPermissions } from '../../providers/permissions';
import { AGENT_ID, commitMessageSetting } from './catalog';
import { Discovery } from './discovery';
import { buildAgentEnv } from './env';
import { SecretBox } from './secretBox';

import type {
    AgentInfo,
    AgentNode,
    AgentPermissions,
    AgentRoleContextSupport,
    AgentSetting,
    CommitMessageProvider,
    ContextLimit,
    GlobalPermissionPresetId,
    ImageGenerationChoice,
    PermissionPresetId,
} from '@clowdy/protocol';
import type { NodeChoice } from '../../providers/node-runtime';
import type { PermissionSupport, Provider } from '../../providers/types';
import type {
    AgentOverride,
    AgentProtocol,
    AgentSettingSpec,
    AgentSpec,
    CustomAgent,
    SettingEffect,
    TaskChannel,
} from './catalog';

/** Detection results are reused this long, so a settings screen can poll without spawning a probe each time. */
const INFO_TTL_MS = 30_000;

/** Fetching an adapter must not download an agent bundled inside it, and must not stop to ask anything. */
/** Asks the package manager to leave optional packages out, so an adapter's bundled copy of its agent is not downloaded. `bun x` may not honor it; the adapters are pointed at the user's own program either way. */
const PACKAGE_RUNNER_ENV = { npm_config_omit: 'optional' };

/** What a run needs to start an agent. */
export interface ResolvedAgent {
    id: string;
    name: string;
    /** The user's own program for the agent, as found on this machine (for an adapter, the program the adapter drives). */
    program: string;
    command: string;
    args: string[];
    /** Variables to start it with, after the user's own environment. */
    env: Record<string, string>;
    login?: string;
    /** The ACP version the engine speaks to it: `AgentSpec.protocol`, and `v1` for a custom agent. */
    protocol: AgentProtocol;
    elicitation?: boolean;
    promptSuggestions?: boolean;
    /** The tokens the agent is told to compact its conversation at; absent when it decides itself. */
    contextLimit?: number;
    /** `AgentSpec.wakesOnBackgroundEnd`: the agent starts no report turn for background work that ended, so the runtime tells it. */
    wakesOnBackgroundEnd?: boolean;
    /** The `_meta` of `session/new`, for the options its adapter reads. */
    sessionMeta?: Record<string, unknown>;
    /** `AgentSpec.denyNativeTools`: how a run's denial of the agent's own tools goes into `sessionMeta`. */
    denyNativeTools?: AgentSpec['denyNativeTools'];
    /** `AgentSpec.roleContext`: how a delegation role's context choice reaches the agent's start. */
    roleContext?: AgentSpec['roleContext'];
    /** `AgentSpec.systemPromptMeta`: the `_meta` of the session requests that carries the system prompt, for an agent that takes it there. */
    systemPromptMeta?: AgentSpec['systemPromptMeta'];
    withoutQuestionTool?: AgentSpec['withoutQuestionTool'];
    /** `AgentSpec.systemPromptEnv`: how the system prompt reaches an agent through the environment it starts with. */
    systemPromptEnv?: AgentSpec['systemPromptEnv'];
    /** The `_meta` of the client capabilities in `initialize` (see `AgentSpec.clientMeta`). */
    clientMeta?: Record<string, unknown>;
    /** A model the run names that the session does not offer is an error (see `AgentSpec.strictModelSelection`). */
    strictModelSelection?: boolean;
    /** `AgentSpec.resumeModelConfigId`: a confirmed model selection fallback for an otherwise opaque resumed session. */
    resumeModelConfigId?: string;
    v1Subagents?: import('./v1-subagents').V1SubagentAdapter;
    /** `AgentSpec.nativeImages`: the calls of the agent's own image tool and where their images are. */
    nativeImages?: AgentSpec['nativeImages'];
    cancelPermissionRequest?: AgentSpec['cancelPermissionRequest'];
    /** The message that makes the agent compact its conversation (`AgentSpec.compact`). */
    compact?: string;
    /** The agent supports `session/fork` with `_meta.jetbrains.air.fork` (`AgentSpec.fork`). */
    fork?: boolean;
    /** The v1 agent accepts mid-turn steering through a concurrent `session/prompt` (`AgentSpec.promptSteer`). */
    promptSteer?: boolean;
    /** The permission preset the agent runs on and what it means for this start: the person's choice for the agent, else the global choice or its supported fallback. */
    permission: { preset: PermissionPresetId; mode?: string; strictMode?: boolean; answer: 'ask' | 'allow' };
}

export type Resolution = { ok: true; agent: ResolvedAgent } | { ok: false; message: string };

interface Stored {
    agents: CustomAgent[];
    overrides: Record<string, AgentOverride>;
    shared?: Partial<Record<'subagents' | 'nativeWorkflows' | 'promptSuggestions', boolean>>;
    /** The provider the person chose to write the title of a chat whose agent gives none; absent for the first words of the message. */
    chatTitleProvider?: string;
    /** Who generates images for the agents that cannot; absent for the default (`DEFAULT_IMAGE_GENERATION`). */
    imageGeneration?: ImageGenerationChoice;
    /** What every agent without a choice of its own runs on (Settings > Chat); absent for Full access. */
    permission?: GlobalPermissionPresetId;
}

export interface AgentRegistryOptions {
    /** Daemon runtime data directory (`agents/`, private Node.js). Also used for `agents.json` when `configDir` is omitted. */
    dataDir?: string;
    /** User-facing config folder holding `agents.json` and `agents.key`. Defaults to `dataDir`. */
    configDir?: string;
    discovery?: Discovery;
    now?: () => number;
    /** The Bun that runs adapter packages with `bun x`: the daemon's own by default, since the daemon runs on Bun. Tests replace it. */
    runtime?: () => Promise<string | undefined>;
    /** The platform agents run on, for what is verified on some only (`AgentSpec.isolation`); this machine's by default. */
    platform?: NodeJS.Platform;
    /** The built-in agents, each one's `spec`; `PROVIDERS` by default. A test hands in its own. */
    providers?: readonly Provider[];
}

export class AgentRegistryError extends Error {
    constructor(
        readonly kind: 'invalid' | 'not_found' | 'conflict',
        message: string
    ) {
        super(message);
    }
}

/**
 * The agents the daemon can run: the built-in providers' specs plus the ones the user added, with what the user changed about
 * each. It finds their programs on this machine and says what is missing; it starts nothing itself.
 */
export class AgentRegistry {
    private stored: Stored = { agents: [], overrides: {} };
    private cache?: { at: number; infos: Promise<AgentInfo[]>; result?: AgentInfo[] };
    private snapshots = new WeakMap<AgentInfo, object>();
    private discovery: Discovery;
    private now: () => number;
    private runtime: () => Promise<string | undefined>;
    private file?: string;
    private box?: SecretBox;
    private dataDir?: string;
    private platform: NodeJS.Platform;
    private providers: readonly Provider[];
    private specs: readonly AgentSpec[];

    constructor(options: AgentRegistryOptions = {}) {
        this.providers = options.providers ?? PROVIDERS;
        this.specs = this.providers.map(provider => {
            const spec = provider.spec;
            if (
                provider.gitTextPriority === undefined ||
                !provider.commitMessage ||
                !provider.pullRequest ||
                spec.settings?.some(setting => setting.id === COMMIT_MESSAGE_SETTING_ID)
            )
                return spec;
            return { ...spec, settings: [...(spec.settings ?? []), commitMessageSetting(spec.name)] };
        });
        this.discovery =
            options.discovery ??
            new Discovery({
                providerInstallDirs: this.specs.flatMap(spec => spec.installDirs ?? []),
                // The private Node.js is the fallback: the person's own comes first on the path.
                fallbackDirs: privateNodeDirs(options.dataDir),
            });
        this.now = options.now ?? Date.now;
        this.platform = options.platform ?? process.platform;
        this.runtime =
            options.runtime ??
            (async () => (process.versions.bun ? process.execPath : (await this.discovery.find(['bun']))?.path));

        const configDir = options.configDir ?? options.dataDir;
        if (options.dataDir) {
            this.dataDir = options.dataDir;
        }
        if (configDir) {
            this.file = join(configDir, 'agents.json');
            this.box = new SecretBox(join(configDir, 'agents.key'));
            this.stored = this.load(this.file);
        }
    }

    /** The search path agents get: the login shell's, then the private Node.js of Clowdy (see `providers/node-runtime.ts`). */
    path(): Promise<string> {
        return this.discovery.path();
    }

    systemNode() {
        return this.discovery.systemNode(true);
    }

    /** The selected user's path without Clowdy's private runtime. */
    systemPath(): Promise<string> {
        return this.discovery.systemPath();
    }

    /**
     * Which Node.js a program that needs at least `minNode` runs on: the person's own where it works, else Clowdy's private copy, else none (`needNpm`: an npm install also
     * needs the person's npm). `fresh` reads the person's environment again.
     */
    async node(minNode: string | undefined, needNpm: boolean, fresh = false): Promise<NodeChoice> {
        return chooseNode(await this.discovery.systemNode(fresh), privateNode(this.dataDir), minNode, needNpm);
    }

    /**
     * The search path of one agent's process. The private Node.js is last, after the person's own, so theirs wins; but a client whose Node.js is older than it needs
     * (`managedNpm.minNode`, Kimi Code) starts with `#!/usr/bin/env node`, so there the private one goes first, as it does for the install that made the client.
     */
    async pathFor(id: string): Promise<string> {
        const minNode = this.providers.find(provider => provider.spec.id === id)?.managedNpm?.minNode;
        const path = await this.path();

        return minNode ? withNodeFirst(await this.node(minNode, false), path) : path;
    }

    /** Whether `id` names an agent, installed or not. Cheap and synchronous: a run on a missing agent fails with a message instead. */
    has(id: string): boolean {
        return this.spec(id) !== undefined || this.stored.agents.some(agent => agent.id === id);
    }

    /** Whether the person left `id` switched on in Clowdy (an agent that is not known counts as on). Synchronous, for refusing a message before a run exists. */
    isEnabled(id: string): boolean {
        return this.stored.overrides[id]?.enabled !== false;
    }

    /** The value of a switch of the agent as the person left it, or `undefined` for an agent that has no such switch. */
    setting(id: string, settingId: string): boolean | undefined {
        const setting = this.has(id)
            ? settingsFor(this.spec(id)).find(candidate => candidate.id === settingId)
            : undefined;

        return setting && settingValue(setting, this.effectiveOverride(id));
    }

    /** Whether Clowdy integrates child sessions from native sub-agents for `id` (the fake test engine, ACP v2, or a v1 sub-agent adapter). */
    supportsNativeSubagents(id: string): boolean {
        if (id === 'fake') return true;
        const spec = this.spec(id);

        return spec?.protocol === 'v2' || Boolean(spec?.v1Subagents);
    }

    /** Whether `id` should use its own native sub-agents in Clowdy rather than delegating only through Clowdy threads. */
    nativeSubagentsEnabled(id: string): boolean {
        if (!this.supportsNativeSubagents(id)) return false;

        const setting = this.setting(id, 'subagents');

        return setting !== undefined ? setting : this.stored.shared?.subagents !== false;
    }

    /** Apply a shared choice without discarding the provider-specific values it replaced. */
    private effectiveOverride(id: string): AgentOverride {
        const override = this.stored.overrides[id] ?? {};
        const supported = settingsFor(this.spec(id));
        const settings = { ...override.settings };
        for (const key of ['subagents', 'nativeWorkflows', 'promptSuggestions'] as const) {
            const value = this.stored.shared?.[key];
            if (value !== undefined && supported.some(setting => setting.id === key)) settings[key] = value;
        }
        return { ...override, settings };
    }

    setSharedSetting(id: 'subagents' | 'nativeWorkflows' | 'promptSuggestions', value: boolean): void {
        this.change(() => {
            this.stored.shared = { ...this.stored.shared, [id]: value };
        });
    }

    /** The message that makes the agent compact its conversation, or `undefined` for an agent with no such command. */
    compactCommand(id: string): string | undefined {
        return this.spec(id)?.compact;
    }

    /** How long the provider declares that its prompt cache is warm. */
    promptCacheTtl(id: string): number | undefined {
        return this.spec(id)?.promptCacheTtlMs;
    }

    /** The door the agent uses for the task tools (`AgentSpec.taskTools`, or `CustomAgent.taskTools` for an agent the person added); the shell for every agent that does not say otherwise. */
    taskChannel(id: string): TaskChannel {
        return this.spec(id)?.taskTools ?? this.stored.agents.find(agent => agent.id === id)?.taskTools ?? 'cli';
    }

    /** The door the agent uses for the work-plan checklist tool (`plan_update`): MCP by default, CLI where MCP is unavailable or gated (Pi, Cursor). */
    planChannel(id: string): TaskChannel {
        return this.spec(id)?.planTools ?? this.stored.agents.find(agent => agent.id === id)?.planTools ?? 'mcp';
    }

    /** Whether a known ACP agent has been verified to forward form elicitation. */
    questionElicitation(id: string, permissionMode?: string): boolean | undefined {
        const agent = this.spec(id) ?? this.stored.agents.find(candidate => candidate.id === id);
        return agent === undefined
            ? undefined
            : agent.elicitation === true &&
                  !(
                      id === 'codex' &&
                      (permissionMode ?? this.permissionPlan(id, this.effectiveOverride(id)).permission.mode) ===
                          'agent-full-access'
                  );
    }

    /** Whether Fork and Edit may be offered for chats of the agent (`AgentSpec.fork`); a custom agent has neither. */
    canFork(id: string): boolean {
        return this.spec(id)?.fork === true;
    }

    questionToolTitles(id: string): readonly string[] {
        return this.spec(id)?.questionToolTitles ?? [];
    }

    nameOf(id: string): string {
        return this.spec(id)?.name ?? this.stored.agents.find(agent => agent.id === id)?.name ?? id;
    }

    /** Synchronous availability from the current discovery snapshot, if one has completed. */
    knownStatus(id: string): AgentInfo['status'] | undefined {
        if (!this.cache || this.now() - this.cache.at > INFO_TTL_MS) return undefined;
        return this.cache.result?.find(info => info.id === id)?.status;
    }

    /** Every agent with its state on this machine. */
    async list(): Promise<AgentInfo[]> {
        for (;;) {
            if (!this.cache || this.now() - this.cache.at > INFO_TTL_MS) {
                this.cache = { at: this.now(), infos: Promise.all(this.entries().map(entry => this.describe(entry))) };
            }
            const snapshot = this.cache;
            let infos: AgentInfo[];
            try {
                infos = await snapshot.infos;
            } catch (error) {
                if (this.cache !== snapshot) continue;
                throw error;
            }
            // A refresh during discovery invalidates even callers already waiting for the old promise.
            if (this.cache === snapshot) {
                snapshot.result = infos;
                for (const info of infos) this.snapshots.set(info, snapshot);
                return infos;
            }
        }
    }

    /** Whether an individual description belongs to the registry's current snapshot. */
    isCurrent(info: AgentInfo): boolean {
        const snapshot = this.snapshots.get(info);
        return snapshot !== undefined && snapshot === this.cache;
    }

    /** Looks again: the next `list` and `resolve` search anew, for when the user installed something. */
    refresh(): void {
        this.discovery.refresh();
        this.cache = undefined;
    }

    /** What to start for `id`, or why it cannot be started. Always searches the machine afresh for the program. */
    async resolve(
        id: string,
        permissionOverride?: 'safe' | 'full',
        permissionPreset?: GlobalPermissionPresetId
    ): Promise<Resolution> {
        return await this.resolveAs(id, true, permissionOverride, permissionPreset);
    }

    isCustom(id: string): boolean {
        return this.stored.agents.some(agent => agent.id === id);
    }

    /**
     * What a read of the agent's account, its models or its sign-in needs: its program and the environment a run of it gets (so a probe sees the
     * `CLAUDE_CONFIG_DIR` or `CODEX_HOME` a run would), except the folder a run keeps apart from the person's (`AgentSpec.isolation`): nothing
     * here chooses a model, and a sign-in has to land where the person's own program and the account read look. `undefined` for an agent that is off or not installed.
     */
    async probeTarget(
        id: string,
        daemonEnv: Record<string, string | undefined> = process.env
    ): Promise<{ program: string; args?: string[]; env: Record<string, string> } | undefined> {
        const resolution = await this.resolveAs(id, false);

        if (!resolution.ok) {
            return undefined;
        }

        const { agent } = resolution;

        return {
            program: agent.program,
            args: [...agent.args],
            env: buildAgentEnv({ daemonEnv, path: await this.pathFor(id), set: agent.env }),
        };
    }

    /* -------------------------------- Changing -------------------------------- */

    add(agent: CustomAgent): void {
        if (!AGENT_ID.test(agent.id)) {
            throw new AgentRegistryError(
                'invalid',
                'An agent id is lowercase letters, digits and dashes, starting with a letter or digit, at most 32 characters'
            );
        }

        if (agent.id === 'fake' || this.has(agent.id)) {
            throw new AgentRegistryError('conflict', `An agent called "${agent.id}" already exists`);
        }

        if (!agent.name.trim() || !agent.command.trim()) {
            throw new AgentRegistryError('invalid', 'An agent needs a name and a command');
        }

        checkProgram(agent.command.trim());
        this.change(() =>
            this.stored.agents.push({ ...agent, name: agent.name.trim(), command: agent.command.trim() })
        );
    }

    update(
        id: string,
        patch: Omit<AgentOverride, 'path' | 'permission'> & {
            path?: string | null;
            permission?: PermissionPresetId | null;
            name?: string;
            command?: string;
            args?: string[];
        }
    ): void {
        const custom = this.stored.agents.find(agent => agent.id === id);

        if (!custom && !this.spec(id)) {
            throw new AgentRegistryError('not_found', `There is no agent called "${id}"`);
        }

        const { name, command, args, path, enabled, env, settings, contextLimit, permission } = patch;

        for (const settingId of Object.keys(settings ?? {})) {
            if (!settingsFor(this.spec(id)).some(setting => setting.id === settingId)) {
                throw new AgentRegistryError('invalid', `${this.nameOf(id)} has no setting called "${settingId}"`);
            }
        }

        if (contextLimit !== undefined && !(this.spec(id)?.contextLimit && isContextLimit(contextLimit))) {
            throw new AgentRegistryError('invalid', `${this.nameOf(id)} has no context limit called "${contextLimit}"`);
        }

        if (permission && !this.permissionsOf(id).presets.some(preset => preset.id === permission)) {
            throw new AgentRegistryError('invalid', `${this.nameOf(id)} has no preset called "${permission}"`);
        }

        if (path) {
            checkProgram(path, true);
        }

        if (command?.trim() && custom) {
            checkProgram(command.trim());
        }

        this.change(() => {
            if (custom) {
                Object.assign(custom, {
                    ...(name?.trim() && { name: name.trim() }),
                    ...(command?.trim() && { command: command.trim() }),
                    ...(args && { args }),
                });
            }

            // Only what the patch names changes; a field left out (or passed as `undefined`) keeps its value.
            const next: AgentOverride = {
                ...this.stored.overrides[id],
                ...(enabled !== undefined && { enabled }),
                ...(env !== undefined && { env }),
                ...(contextLimit !== undefined && { contextLimit }),
                ...(settings !== undefined && { settings: { ...this.stored.overrides[id]?.settings, ...settings } }),
            };

            if (path === null) {
                delete next.path;
            } else if (path !== undefined) {
                next.path = path;
            }

            if (permission === null) {
                delete next.permission;
            } else if (permission !== undefined) {
                next.permission = permission;
            }

            this.stored.overrides[id] = next;
        });
    }

    /** The providers that can write a chat's title (`Provider.chatTitle`), in the order the agents are listed. */
    chatTitleProviders(): string[] {
        return this.providers.filter(provider => provider.chatTitle).map(provider => provider.spec.id);
    }

    /** What every agent without a choice of its own runs on: the person's choice, else Full access. */
    globalPermission(): GlobalPermissionPresetId {
        return this.stored.permission ?? DEFAULT_GLOBAL_PERMISSION;
    }

    /** Saves the one choice in `agents.json`, which a restart keeps. Agents the person chose a preset for keep it. */
    setGlobalPermission(preset: GlobalPermissionPresetId): void {
        if (!GLOBAL_PERMISSION_PRESETS.includes(preset)) {
            throw new AgentRegistryError('invalid', `There is no preset called "${preset}" for every agent`);
        }

        this.change(() => {
            if (preset === DEFAULT_GLOBAL_PERMISSION) delete this.stored.permission;
            else this.stored.permission = preset;
        });
    }

    /** The provider the person chose to write titles, or `undefined` for the first words of the message: a stored choice that no provider can honour any more counts as none. */
    chatTitleProvider(): string | undefined {
        const chosen = this.stored.chatTitleProvider;

        return chosen !== undefined && this.chatTitleProviders().includes(chosen) ? chosen : undefined;
    }

    /** Saves the one choice in `agents.json`, which a restart keeps. `null` is the first words of the message. */
    setChatTitleProvider(provider: string | null): void {
        if (provider !== null && !this.chatTitleProviders().includes(provider))
            throw new AgentRegistryError('invalid', 'The selected agent cannot write chat titles');

        this.change(() => {
            if (provider === null) delete this.stored.chatTitleProvider;
            else this.stored.chatTitleProvider = provider;
        });
    }

    /** The providers that can generate an image for another agent, in the automatic order (`ImageCapability.priority`). */
    imageProviders(): Provider[] {
        return this.providers
            .filter(provider => provider.images)
            .sort((a, b) => a.images!.priority - b.images!.priority);
    }

    /** Whether the agent has an image tool of its own (`AgentSpec.ownImages`). */
    hasOwnImages(id: string): boolean {
        return this.spec(id)?.ownImages === true;
    }

    /** What the agent is told of its image sub-agent where native sub-agents are off (`NativeImageAdapter.subagentNote`). */
    imageSubagentNote(id: string): string | undefined {
        return this.spec(id)?.nativeImages?.subagentNote;
    }

    /** Who generates images for the agents that cannot. A stored provider that no longer can stays the choice, which the app shows as unavailable: a prompt never goes to one the person did not choose. */
    imageGeneration(): ImageGenerationChoice {
        return this.stored.imageGeneration ?? DEFAULT_IMAGE_GENERATION;
    }

    /** Saves the one choice in `agents.json`, which a restart keeps. */
    setImageGeneration(choice: ImageGenerationChoice): void {
        const named =
            choice.mode === 'off' ? [] : [choice.mode === 'provider' ? choice.provider : null, choice.fallback];

        for (const id of named) {
            if (id !== null && !this.imageProviders().some(provider => provider.spec.id === id))
                throw new AgentRegistryError('invalid', 'The selected agent cannot generate images');
        }

        if (choice.mode === 'provider' && choice.fallback === choice.provider)
            throw new AgentRegistryError('invalid', 'The fallback must be another agent');

        this.change(() => {
            if (choice.mode === 'automatic' && choice.fallback === null) delete this.stored.imageGeneration;
            else this.stored.imageGeneration = choice;
        });
    }

    /** Provider declarations for services that execute and inspect these same agents. */
    providerDeclarations(): readonly Provider[] {
        return this.providers;
    }

    gitTextProviders(): string[] {
        return this.providers
            .filter(
                provider => provider.gitTextPriority !== undefined && provider.commitMessage && provider.pullRequest
            )
            .slice()
            .sort((a, b) => a.gitTextPriority! - b.gitTextPriority! || a.spec.id.localeCompare(b.spec.id))
            .map(provider => provider.spec.id);
    }

    /** Writes one choice using the existing settings file, so a failed save cannot leave two choices active. */
    setCommitMessageProvider(provider: CommitMessageProvider | null): void {
        const ids = this.gitTextProviders();
        if (provider !== null && !ids.includes(provider))
            throw new AgentRegistryError('invalid', 'The selected agent cannot generate Git text');
        this.change(() => {
            for (const id of ids) {
                if (this.setting(id, COMMIT_MESSAGE_SETTING_ID) === undefined) continue;

                const override = this.stored.overrides[id];
                this.stored.overrides[id] = {
                    ...override,
                    settings: { ...override?.settings, [COMMIT_MESSAGE_SETTING_ID]: id === provider },
                };
            }
        });
    }

    remove(id: string): void {
        if (!this.stored.agents.some(agent => agent.id === id)) {
            throw new AgentRegistryError(
                this.spec(id) ? 'invalid' : 'not_found',
                this.spec(id)
                    ? `${this.nameOf(id)} is built in; switch it off instead`
                    : `There is no custom agent called "${id}"`
            );
        }

        this.change(() => {
            this.stored.agents = this.stored.agents.filter(agent => agent.id !== id);
            delete this.stored.overrides[id];
        });
    }

    /* -------------------------------- Resolving ------------------------------- */

    private spec(id: string): AgentSpec | undefined {
        return this.specs.find(spec => spec.id === id);
    }

    /** The permission presets the agent offers: its provider's own, else the client's pair (which every custom agent has). */
    private permissionsOf(id: string): PermissionSupport {
        return this.providers.find(provider => provider.spec.id === id)?.permissions ?? clientPermissions;
    }

    /**
     * What the preset the agent runs on does to its next start: the person's choice, or the provider's default when they chose none or chose one the agent no
     * longer offers.
     */
    private permissionPlan(
        id: string,
        override: AgentOverride,
        permissionOverride?: 'safe' | 'full',
        permissionPreset?: GlobalPermissionPresetId
    ): { permission: ResolvedAgent['permission']; effect: SettingEffect } {
        const support = this.permissionsOf(id);
        const preset =
            (permissionPreset &&
                followedPreset(
                    support.presets.map(candidate => candidate.id),
                    permissionPreset
                )) ??
            (permissionOverride && overridePreset(support, permissionOverride)) ??
            effectivePreset(support, override, this.globalPermission());
        const { mode, strictMode, effect, answer } = support.apply(preset);

        return {
            permission: { preset, ...(mode !== undefined && { mode }), ...(strictMode && { strictMode }), answer },
            effect: effect ?? {},
        };
    }

    private entries(): Entry[] {
        return [
            ...this.specs.map(spec => ({ id: spec.id, name: spec.name, custom: false as const, spec })),
            ...this.stored.agents.map(agent => ({ id: agent.id, name: agent.name, custom: true as const, agent })),
        ];
    }

    /** The program that shows `entry` is installed: the user's chosen path, else the first of the usual names found. */
    private async program(entry: Entry): Promise<string | undefined> {
        const chosen = this.stored.overrides[entry.id]?.path;

        if (chosen) {
            return existsSync(chosen) ? chosen : undefined;
        }

        if (entry.custom) {
            return isAbsolute(entry.agent.command)
                ? existsSync(entry.agent.command)
                    ? entry.agent.command
                    : undefined
                : (await this.discovery.find([entry.agent.command]))?.path;
        }

        const provider = this.providers.find(provider => provider.spec.id === entry.id);
        const names = (this.platform === 'win32' && provider?.windowsPrograms) || entry.spec.programs;
        const external = (await this.discovery.find([...names]))?.path;
        const managed = provider?.managedNpm;
        return external ?? (managed && managedProgram(this.dataDir, entry.id, managed.binary));
    }

    private async resolveAs(
        id: string,
        isolate: boolean,
        permissionOverride?: 'safe' | 'full',
        permissionPreset?: GlobalPermissionPresetId
    ): Promise<Resolution> {
        const entry = this.entries().find(candidate => candidate.id === id);

        return entry
            ? this.build(entry, isolate, permissionOverride, permissionPreset)
            : { ok: false, message: `There is no agent called "${id}"` };
    }

    /**
     * The folder an agent's run keeps its own state in, so the run changes nothing of the person's (see `AgentSpec.isolation`), made before the
     * agent starts (owner only: it holds its session history). Nothing without a data folder, off the platforms where it is verified, or where
     * the person's own value for the variable is set (theirs wins). A message when the folder cannot be made: the run then fails with it, rather
     * than start on the person's own folder and change their default.
     */
    private isolation(
        spec: AgentSpec,
        override: AgentOverride
    ): { env: Record<string, string> } | { message: string } | undefined {
        const { isolation } = spec;

        if (
            !isolation ||
            !this.dataDir ||
            !isolation.platforms.includes(this.platform) ||
            override.env?.[isolation.env] !== undefined
        ) {
            return undefined;
        }

        const folder = join(this.dataDir, 'agents', isolation.dir);

        try {
            mkdirSync(folder, { recursive: true, mode: 0o700 });
        } catch (error) {
            return {
                message: `${spec.name} was not started: Clowdy could not make ${folder}, where it keeps ${spec.name}'s own settings apart from yours (${errorMessage(error)})`,
            };
        }

        return { env: { [isolation.env]: folder } };
    }

    /** `isolate`: for a run, the agent's own folder is made and named in its environment. A listing and a read pass `false` and touch no disk. */
    private async build(
        entry: Entry,
        isolate: boolean,
        permissionOverride?: 'safe' | 'full',
        permissionPreset?: GlobalPermissionPresetId
    ): Promise<Resolution> {
        const override = this.effectiveOverride(entry.id);

        if (!this.isEnabled(entry.id)) {
            return { ok: false, message: `${entry.name} is switched off in Clowdy` };
        }

        const program = await this.program(entry);

        if (!program) {
            return {
                ok: false,
                message: override.path
                    ? `The selected program for ${entry.name} was not found. Change its path in Advanced, then try again`
                    : entry.custom
                      ? `The command "${entry.agent.command}" of ${entry.name} was not found`
                      : `${entry.name} is not installed: no \`${entry.spec.programs[0]}\` command was found. Install it, then try again`,
            };
        }

        const permit = this.permissionPlan(entry.id, override, permissionOverride, permissionPreset);

        if (entry.custom) {
            return {
                ok: true,
                agent: {
                    id: entry.id,
                    name: entry.name,
                    program,
                    command: program,
                    args: entry.agent.args,
                    env: { ...entry.agent.env, ...override.env },
                    protocol: 'v1',
                    promptSuggestions: settingValue(PROMPT_SUGGESTIONS_SETTING, override),
                    ...(entry.agent.elicitation && { elicitation: true }),
                    permission: permit.permission,
                },
            };
        }

        const { spec } = entry;
        const apart = isolate ? this.isolation(spec, override) : undefined;

        if (apart && 'message' in apart) {
            return { ok: false, message: apart.message };
        }

        const managed = this.providers.find(provider => provider.spec.id === entry.id)?.managedNpm;
        const managedEnv =
            managed && !override.path && program === managedProgram(this.dataDir, entry.id, managed.binary)
                ? managed.managedEnv
                : undefined;
        const applied = appliedSettings(spec, override, permit.effect);
        const folded = spec.foldEffects?.(applied.effects, spec.sessionMeta);
        const limit = contextLimitOf(spec, override);
        // The person's own variable replaces the one that carries the limit, and the agent then never hears of it.
        const limitReplaced =
            typeof limit === 'number' &&
            Object.keys({ ...spec.contextLimit?.effect(limit).env, ...folded?.env }).some(
                name => override.env?.[name] !== undefined
            );
        const base = {
            promptSuggestions: settingValue(PROMPT_SUGGESTIONS_SETTING, override),
            id: spec.id,
            name: spec.name,
            login: spec.login,
            protocol: spec.protocol ?? 'v1',
            ...(this.questionElicitation(spec.id, permit.permission.mode) && { elicitation: true }),
            ...(spec.wakesOnBackgroundEnd && { wakesOnBackgroundEnd: true }),
            sessionMeta: folded?.sessionMeta ?? spec.sessionMeta,
            ...(spec.denyNativeTools && { denyNativeTools: spec.denyNativeTools }),
            ...(spec.roleContext && { roleContext: spec.roleContext }),
            ...(spec.systemPromptMeta && { systemPromptMeta: spec.systemPromptMeta }),
            ...(spec.withoutQuestionTool && { withoutQuestionTool: spec.withoutQuestionTool }),
            ...(spec.systemPromptEnv && { systemPromptEnv: spec.systemPromptEnv }),
            ...(spec.clientMeta && { clientMeta: spec.clientMeta }),
            ...(spec.strictModelSelection && { strictModelSelection: true }),
            ...(spec.resumeModelConfigId && { resumeModelConfigId: spec.resumeModelConfigId }),
            ...(spec.v1Subagents && { v1Subagents: spec.v1Subagents }),
            ...(spec.nativeImages && { nativeImages: spec.nativeImages }),
            ...(spec.cancelPermissionRequest && { cancelPermissionRequest: spec.cancelPermissionRequest }),
            ...(spec.compact && { compact: spec.compact }),
            ...(spec.fork && { fork: true }),
            ...(spec.promptSteer && { promptSteer: true }),
            ...(typeof limit === 'number' && !limitReplaced && { contextLimit: limit }),
            permission: permit.permission,
        };

        if (spec.launch.kind === 'binary') {
            return {
                ok: true,
                agent: {
                    ...base,
                    program,
                    command: program,
                    args: [...spec.launch.args, ...applied.args],
                    env: withoutRemoved({
                        ...spec.env,
                        ...apart?.env,
                        ...applied.env,
                        ...folded?.env,
                        ...override.env,
                        ...managedEnv,
                    }),
                },
            };
        }

        const runtime = await this.runtime();

        if (!runtime) {
            return {
                ok: false,
                message: `${spec.name} needs Bun: its adapter is fetched with \`bun x\`, and no bun was found. Install Bun, then try again`,
            };
        }

        return {
            ok: true,
            agent: {
                ...base,
                program,
                command: runtime,
                args: ['x', '--bun', spec.launch.package, ...applied.args],
                env: withoutRemoved({
                    ...PACKAGE_RUNNER_ENV,
                    ...spec.env,
                    ...apart?.env,
                    ...applied.env,
                    ...folded?.env,
                    [spec.launch.pathEnv]: program,
                    ...override.env,
                    ...managedEnv,
                }),
            },
        };
    }

    /** What the environment has of the Node.js and npm an npm install of a client needs (`AgentInfo.node`); `Maintenance.decorate` adds what can be done about it. */
    private async nodeOf(minNode: string | undefined): Promise<AgentNode> {
        const choice = await this.node(minNode, true);
        const required = minNode && { required: minNode };

        return choice.source === 'none'
            ? { state: choice.state, ...required, ...(choice.found && { found: choice.found }) }
            : { state: 'ready', ...required, ...(choice.source === 'private' && { private: true }) };
    }

    private async describe(entry: Entry): Promise<AgentInfo> {
        const override = this.effectiveOverride(entry.id);
        const resolution = await this.build(entry, false);
        const program = resolution.ok ? resolution.agent.program : await this.program(entry);
        const spec = entry.custom ? undefined : entry.spec;
        const fetches = spec?.launch.kind === 'package' ? spec.launch.package : undefined;
        const launch = entry.custom ? [entry.agent.command, ...entry.agent.args].join(' ') : launchLine(entry.spec);
        const enabled = this.isEnabled(entry.id);
        const missingRunner = program !== undefined && !resolution.ok && enabled;
        const provider = !entry.custom ? this.providers.find(candidate => candidate.spec.id === entry.id) : undefined;
        const installGuide =
            (this.platform === 'win32' ? provider?.windowsInstallGuide : undefined) ?? provider?.installGuide;

        return {
            id: entry.id,
            name: entry.name,
            custom: entry.custom,
            ...(entry.custom && { customCommand: { command: entry.agent.command, args: [...entry.agent.args] } }),
            enabled,
            status: !enabled ? 'disabled' : resolution.ok ? 'ready' : missingRunner ? 'needs-runtime' : 'missing',
            ...(!resolution.ok && enabled && { detail: resolution.message }),
            ...(program && { path: program }),
            ...(!program && !override.path && installGuide && { installGuide }),
            ...(program && provider?.updateGuide && { updateGuide: provider.updateGuide }),
            ...(provider?.managedNpm &&
                this.dataDir &&
                ['darwin', 'linux'].includes(this.platform) && {
                    node: await this.nodeOf(provider.managedNpm.minNode),
                }),
            ...(program && { version: await this.discovery.version(program, await this.pathFor(entry.id)) }),
            launch,
            ...(fetches && { fetches }),
            ...(spec?.login && { login: spec.login }),
            ...(spec?.compact && { canCompact: true }),
            ...(spec?.promptCacheTtlMs !== undefined && { promptCacheTtlMs: spec.promptCacheTtlMs }),
            ...(spec?.envExample && { envExample: spec.envExample }),
            ...(spec?.roleContext && { roleContext: roleContextInfo(spec.roleContext) }),
            settings: settingsOf(spec, override),
            ...(spec?.contextLimit && {
                contextLimit: {
                    value: contextLimitOf(spec, override)!,
                    default: spec.contextLimit.default,
                    options: CONTEXT_LIMITS,
                },
            }),
            ...(this.gitTextProviders().includes(entry.id) && {
                gitTextPriority: this.providers.find(provider => provider.spec.id === entry.id)!.gitTextPriority,
            }),
            ...(provider?.chatTitle && {
                chatTitles: {
                    selected: this.chatTitleProvider() === entry.id,
                    ...(provider.ownModel && { ownModel: true as const }),
                },
            }),
            ...(provider?.images && {
                imageGeneration: {
                    ...(provider.images.edits && { edits: true as const }),
                    choice: this.imageGeneration(),
                },
            }),
            ...(provider?.textNote && { textNote: provider.textNote }),
            ...(provider?.textNoteMessage && { textNoteMessage: provider.textNoteMessage }),
            permissions: permissionsInfo(this.permissionsOf(entry.id), override, this.globalPermission()),
            ...((override.path || override.env) && {
                overrides: {
                    ...(override.path && { path: override.path }),
                    ...(override.env && { env: override.env }),
                },
            }),
        };
    }

    /* -------------------------------- Persisting ------------------------------ */

    private load(file: string): Stored {
        try {
            return this.opened(parseStored(JSON.parse(readFileSync(file, 'utf8')), this.specs));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn(
                    `[clowdy] ${file} could not be read; custom agents and agent settings are ignored: ${(error as Error).message}`
                );
            }

            return { agents: [], overrides: {} };
        }
    }

    /** What the file holds, with the values of every agent's environment opened. A value that cannot be opened is left out, with a warning that names it and not what it was. */
    private opened(stored: Stored): Stored {
        for (const [id, override] of Object.entries(stored.overrides)) {
            if (!override.env) {
                continue;
            }

            const env: Record<string, string> = {};

            for (const [name, value] of Object.entries(override.env)) {
                const opened = this.box?.open(value);

                if (opened === undefined) {
                    console.warn(
                        `[clowdy] ${name} of ${id} could not be opened and is ignored: set it again in the agent's Environment`
                    );
                } else {
                    env[name] = opened;
                }
            }

            if (Object.keys(env).length > 0) {
                override.env = env;
            } else {
                delete override.env;
            }
        }

        return stored;
    }

    /** What is written: the values of every agent's environment sealed, the rest as it is. */
    private sealed(): Stored {
        const box = this.box;

        if (!box) {
            return this.stored;
        }

        return {
            ...this.stored,
            overrides: Object.fromEntries(
                Object.entries(this.stored.overrides).map(([id, override]) => [
                    id,
                    override.env
                        ? {
                              ...override,
                              env: Object.fromEntries(
                                  Object.entries(override.env).map(([name, value]) => [name, box.seal(value)])
                              ),
                          }
                        : override,
                ])
            ),
        };
    }

    /** Applies a change and writes it. A change that cannot be written is not kept in memory either. */
    private change(mutate: () => void): void {
        const before = structuredClone(this.stored);

        try {
            mutate();
            this.save();
        } catch (error) {
            this.stored = before;

            throw error;
        }

        this.cache = undefined;
    }

    private save(): void {
        if (!this.file) {
            return;
        }

        mkdirSync(dirname(this.file), { recursive: true });
        // A write that dies half-way must not leave a file nobody can read. The file holds keys the user gave an agent, sealed (`SecretBox`).
        writeFileSync(`${this.file}.tmp`, JSON.stringify(this.sealed(), null, 2), { mode: 0o600 });
        renameSync(`${this.file}.tmp`, this.file);
    }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isPreset = (value: unknown): value is PermissionPresetId => PERMISSION_PRESETS.some(preset => preset === value);
const isGlobalPreset = (value: unknown): value is GlobalPermissionPresetId =>
    GLOBAL_PERMISSION_PRESETS.some(preset => preset === value);
const isStrings = (value: unknown): value is Record<string, string> =>
    isRecord(value) && Object.values(value).every(item => typeof item === 'string');

/**
 * A program is a name looked up on the search path or an absolute path. A relative path would be read against whatever
 * folder the daemon happens to run in, and against the project's when it starts.
 */
function checkProgram(program: string, pathOnly = false): void {
    if (isAbsolute(program) || (!pathOnly && !/[\\/]/.test(program))) {
        return;
    }

    throw new AgentRegistryError(
        'invalid',
        pathOnly ? 'A path to a program must be absolute' : 'A command is a program name or an absolute path'
    );
}

/** Reads `agents.json` for what it is worth: whatever is damaged or foreign in it is left out, the rest is kept. */
function parseStored(data: unknown, specs: readonly AgentSpec[]): Stored {
    const record = isRecord(data) ? data : {};
    const known = new Set(['fake', ...specs.map(spec => spec.id)]);
    const agents = new Map<string, CustomAgent>();

    for (const entry of Array.isArray(record.agents) ? record.agents : []) {
        if (
            !isRecord(entry) ||
            typeof entry.id !== 'string' ||
            !AGENT_ID.test(entry.id) ||
            known.has(entry.id) ||
            agents.has(entry.id) ||
            typeof entry.command !== 'string' ||
            !entry.command.trim()
        ) {
            continue;
        }

        const name = typeof entry.name === 'string' ? entry.name.trim() : '';

        agents.set(entry.id, {
            id: entry.id,
            name: name || entry.id,
            command: entry.command.trim(),
            args: Array.isArray(entry.args) ? entry.args.map(String) : [],
            ...(isStrings(entry.env) && { env: entry.env }),
            ...((entry.taskTools === 'cli' || entry.taskTools === 'mcp') && { taskTools: entry.taskTools }),
            ...((entry.planTools === 'cli' || entry.planTools === 'mcp') && { planTools: entry.planTools }),
            ...(entry.elicitation === true && { elicitation: true }),
        });
    }

    const overrides: Record<string, AgentOverride> = {};

    for (const [id, value] of Object.entries(isRecord(record.overrides) ? record.overrides : {})) {
        if (isRecord(value)) {
            const settings = isRecord(value.settings) ? { ...value.settings } : undefined;
            // Claude Code had a switch for the 1M context instead of a limit. Off held it at 200K, so that is the limit it becomes.
            const heldAt200k = id === 'claude' && settings?.longContext === false;
            delete settings?.longContext;
            const contextLimit = value.contextLimit ?? (heldAt200k ? 200_000 : undefined);

            overrides[id] = {
                ...(typeof value.enabled === 'boolean' && { enabled: value.enabled }),
                ...(typeof value.path === 'string' && value.path !== '' && { path: value.path }),
                ...(isStrings(value.env) && { env: value.env }),
                ...(settings && {
                    settings: Object.fromEntries(
                        Object.entries(settings).filter(
                            (entry): entry is [string, boolean] => typeof entry[1] === 'boolean'
                        )
                    ),
                }),
                ...(isContextLimit(contextLimit) && { contextLimit }),
                ...(isPreset(value.permission) && { permission: value.permission }),
            };
        }
    }

    const shared = isRecord(record.shared)
        ? {
              ...(typeof record.shared.nativeWorkflows === 'boolean' && {
                  nativeWorkflows: record.shared.nativeWorkflows,
              }),
              ...(typeof record.shared.subagents === 'boolean' && { subagents: record.shared.subagents }),
              ...(typeof record.shared.promptSuggestions === 'boolean' && {
                  promptSuggestions: record.shared.promptSuggestions,
              }),
          }
        : undefined;
    return {
        agents: [...agents.values()],
        overrides,
        ...(shared && { shared }),
        ...(typeof record.chatTitleProvider === 'string' &&
            AGENT_ID.test(record.chatTitleProvider) && { chatTitleProvider: record.chatTitleProvider }),
        ...storedImageGeneration(record.imageGeneration),
        ...(isGlobalPreset(record.permission) &&
            record.permission !== DEFAULT_GLOBAL_PERMISSION && { permission: record.permission }),
    };
}

/** The choice of `agents.setImageGeneration` as the file holds it; one that is not a choice is left out, which is the default. */
function storedImageGeneration(value: unknown): Pick<Stored, 'imageGeneration'> {
    if (!isRecord(value)) return {};
    if (value.mode === 'off') return { imageGeneration: { mode: 'off' } };

    const id = (name: unknown) => (typeof name === 'string' && AGENT_ID.test(name) ? name : null);
    const fallback = id(value.fallback);
    const provider = id(value.provider);

    if (value.mode === 'provider' && provider !== null)
        return { imageGeneration: { mode: 'provider', provider, fallback: fallback === provider ? null : fallback } };

    return value.mode === 'automatic' ? { imageGeneration: { mode: 'automatic', fallback } } : {};
}

const settingValue = (setting: AgentSettingSpec, override: AgentOverride): boolean =>
    override.settings?.[setting.id] ?? setting.default;

/** The agent's settings with their values, for a person to see and change. */
const PROMPT_SUGGESTIONS_SETTING: AgentSettingSpec = {
    id: 'promptSuggestions',
    label: 'Suggest next messages',
    labelMessage: { key: 'daemon_6e970fb33fb5' },
    description:
        'Let the agent predict your next message when supported. Applies to new sessions and may use an additional model request.',
    descriptionMessage: { key: 'daemon_7e0e9d325d67' },
    default: true,
};

function settingsFor(spec?: AgentSpec): AgentSettingSpec[] {
    const settings = spec?.settings ?? [];
    return settings.some(setting => setting.id === PROMPT_SUGGESTIONS_SETTING.id)
        ? settings
        : [...settings, PROMPT_SUGGESTIONS_SETTING];
}

function settingsOf(spec: AgentSpec | undefined, override: AgentOverride): AgentSetting[] {
    return settingsFor(spec).map(setting => ({
        id: setting.id,
        label: setting.label,
        labelMessage: setting.labelMessage,
        description: setting.description,
        descriptionMessage: setting.descriptionMessage,
        value: settingValue(setting, override),
        default: setting.default,
    }));
}

/** The person's choice of permission preset, unless the agent no longer offers it (written by hand, or left from a provider that offered more). */
const chosenPreset = (support: PermissionSupport, override: AgentOverride): PermissionPresetId | undefined =>
    support.presets.some(preset => preset.id === override.permission) ? override.permission : undefined;

const overridePreset = (support: PermissionSupport, override: 'safe' | 'full'): PermissionPresetId | undefined => {
    const has = (id: PermissionPresetId) => support.presets.some(candidate => candidate.id === id);
    if (override === 'full') return has('full') ? 'full' : undefined;
    if (has('auto')) return 'auto';
    return has('full') ? 'full' : undefined;
};

/** What an agent runs on: the person's choice for it, else the global choice or its supported fallback. */
const effectivePreset = (
    support: PermissionSupport,
    override: AgentOverride,
    global: GlobalPermissionPresetId
): PermissionPresetId =>
    chosenPreset(support, override) ??
    followedPreset(
        support.presets.map(preset => preset.id),
        global
    );

/** The permission presets of an agent for a person to see and pick from: the names are the same for every agent, the descriptions are the agent's own. A chosen preset the agent no longer offers is not shown as chosen. */
function permissionsInfo(
    support: PermissionSupport,
    override: AgentOverride,
    global: GlobalPermissionPresetId
): AgentPermissions {
    const chosen = chosenPreset(support, override);

    return {
        presets: support.presets.map(({ id, description, descriptionMessage }) => ({
            id,
            name: PERMISSION_PRESET_NAMES[id],
            description,
            descriptionMessage,
            nameMessage: { key: `daemon_permission_${id.replaceAll('-', '_')}` },
        })),
        ...(chosen && { value: chosen }),
        global,
        effective: effectivePreset(support, override, global),
    };
}

const isContextLimit = (value: unknown): value is ContextLimit =>
    value === 'auto' || (typeof value === 'number' && CONTEXT_LIMITS.includes(value));

/** What the agent compacts at: the person's choice, else Clowdy's default for it. Nothing for an agent that takes no limit. */
const contextLimitOf = (spec: AgentSpec, override: AgentOverride): ContextLimit | undefined =>
    spec.contextLimit && (override.contextLimit ?? spec.contextLimit.default);

/** Launch and session effects from settings followed by the chosen permission preset. Later environment overrides win. */
function appliedSettings(spec: AgentSpec, override: AgentOverride, permission: SettingEffect = {}) {
    const limit = contextLimitOf(spec, override);
    const effects = [
        ...(spec.settings ?? []).map(setting => setting.effect?.(settingValue(setting, override)) ?? {}),
        (typeof limit === 'number' && spec.contextLimit?.effect(limit)) || {},
        permission,
    ];
    const env: Record<string, string | null> = {};
    for (const effect of effects) Object.assign(env, effect.env);
    return { env, effects, args: effects.flatMap(effect => effect.args ?? []) };
}

/** The environment with the variables a setting removed (`null`) taken out. */
function withoutRemoved(env: Record<string, string | null>): Record<string, string> {
    return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== null));
}

/** How an agent starts, as a person would type it. */
function launchLine({ launch, programs }: AgentSpec): string {
    switch (launch.kind) {
        case 'package':
            return `bun x --bun ${launch.package}`;
        case 'binary':
            return [programs[0], ...launch.args].join(' ');
    }
}

type Entry =
    | { id: string; name: string; custom: false; spec: AgentSpec }
    | { id: string; name: string; custom: true; agent: CustomAgent };

/** What a role's context policy changes on the agent (`AgentInfo.roleContext`): the parts its adapter declares. */
function roleContextInfo(adapter: NonNullable<AgentSpec['roleContext']>): AgentRoleContextSupport {
    return {
        ...(adapter.skillCatalog && { skillCatalog: true }),
        ...(adapter.mcpServers && { mcpServers: true }),
        ...(adapter.note && { note: adapter.note }),
    };
}
