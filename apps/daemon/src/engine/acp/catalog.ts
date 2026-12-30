import { COMMIT_MESSAGE_SETTING_ID } from '@clowdy/protocol';

import type { ContextLimit, MessageDescriptor, PermissionPresetId } from '@clowdy/protocol';

/** How an agent is started over ACP. */
export type Launch =
    /** The agent's own program speaks ACP when given these arguments (`cursor-agent acp`). */
    | { kind: 'binary'; args: string[] }
    /**
     * An adapter package wraps the agent. It is fetched on first use by `bun x --bun` (the daemon's own Bun; no Node is needed); `pathEnv` is the variable that points it at
     * the user's own installed program, so the adapter's bundled copy of the agent is neither downloaded nor used.
     */
    | { kind: 'package'; package: string; pathEnv: string };

/** What the agent is started with for one value of a setting. A variable that is `null` is taken out of the environment. */
export interface SettingEffect {
    env?: Record<string, string | null>;
    /** Arguments appended to the ACP launch command. */
    args?: readonly string[];
    /** Opaque provider-owned data, folded by the provider at launch. */
    providerData?: unknown;
}

/** A switch Clowdy can turn by itself: it affects the agent's launch or session options, or is read by the daemon alone. */
export interface AgentSettingSpec {
    id: string;
    labelMessage?: MessageDescriptor;
    label: string;
    descriptionMessage?: MessageDescriptor;
    description: string;
    default: boolean;
    /** What the agent is started with for a value; absent for a switch only the daemon reads (it does nothing to the agent). */
    effect?: (on: boolean) => SettingEffect;
}

/**
 * The switch of an agent that may write the commit message the Changes tab's Generate button asks for (`src/providers/generate.ts` runs it, with no tools). Off by default: nothing
 * of the person's changes goes to a model unless they turned it on for an agent. Only the daemon reads it (it does nothing to the agent's own runs).
 */
export const COMMIT_MESSAGE_SETTING = COMMIT_MESSAGE_SETTING_ID;

export const commitMessageSetting = (agent: string, ownModel = false, note?: string): AgentSettingSpec => ({
    id: COMMIT_MESSAGE_SETTING,
    label: 'Commit messages',
    labelMessage: { key: 'daemon_c3b7f4d18d4f' },
    // An agent that has no model of its own (OpenCode, Pi, Hermes) sends it to whichever model the person set it up with: where that is, is theirs to know. `note` is what a run costs, when the agent bills it.
    description: `${
        ownModel
            ? `Send the changed files to the model ${agent} is set up with to write commit messages`
            : `Send the changed files to ${agent} to write commit messages`
    }${note ? `. ${note}` : ''}`,
    descriptionMessage: {
        key: ownModel ? 'daemon_commit_configured_model' : 'daemon_commit_agent',
        values: { agent, note: note ?? '' },
    },
    default: false,
});

/** The ACP version a layer of the engine speaks to an agent (`layer.ts`). */
export type AgentProtocol = 'v1' | 'v2';

/** A built-in agent: what finds it, how it starts, and what to tell the user about it. */
export interface AgentSpec {
    id: string;
    name: string;
    /** Default concurrent run cap, otherwise the shared agent cap. */
    runCap?: number;
    /** Additional titles used for the question tool. */
    questionToolTitles?: readonly string[];
    /** Fold provider data from settings and permissions into launch effects. */
    foldEffects?: (
        effects: readonly SettingEffect[],
        meta: Record<string, unknown> | undefined
    ) => {
        env?: Record<string, string | null>;
        sessionMeta?: Record<string, unknown>;
    };
    /** Program names that show the agent is installed; the first one found wins. */
    programs: string[];
    /** Additional install directories relative to the home directory, searched for all agents. */
    installDirs?: readonly string[];
    launch: Launch;
    /** Variables the agent is always started with. */
    env?: Record<string, string>;
    /**
     * Takes the agent's own question tool away for a session, so that questions come only through `ask_user`: the variables to add, given everything the
     * process would start with (the person's own values among them, which are added to and never replaced). `undefined` leaves the environment as it is.
     */
    withoutQuestionTool?: (env: Readonly<Record<string, string>>) => Record<string, string> | undefined;
    /** What a person runs in a terminal to sign in. */
    login?: string;
    /** Sent as the `_meta` of `session/new`: options the agent's adapter reads (Claude's adapter takes SDK options under `claudeCode.options`). */
    sessionMeta?: Record<string, unknown>;
    /**
     * The session's `_meta` (as settings and the permission preset folded it) with `tools`, the agent's own tools a run may not have, added to what its
     * adapter removes from the session. It only adds: what the settings deny stays denied. Only an agent whose adapter is known to remove the tools has
     * it (Claude Code: `disallowedTools`); a run that denies tools of an agent without it is refused (`NativeToolDeny`).
     */
    denyNativeTools?: (meta: Record<string, unknown> | undefined, tools: readonly string[]) => Record<string, unknown>;
    /** What a delegation role can change about what this agent loads into a session (`RoleContextAdapter`). Absent: nothing, and a role's choice for it refuses the turn. */
    roleContext?: RoleContextAdapter;
    /**
     * For an agent that takes the system prompt in the `_meta` of its session requests and not in the `systemPrompt` field (Antigravity's `_meta.antigravity.systemPrompt.append`): the
     * `_meta` that carries `text`, merged into `sessionMeta` on `session/new`, `session/resume` and `session/load` (the agent forgets it between processes, so every request needs it).
     * Its session then has the prompt, and the first message is not put behind it. ACP v1 only.
     */
    systemPromptMeta?: (text: string) => Record<string, unknown>;
    /**
     * For an agent that reads its standing instructions from its own configuration, which it takes from its environment when its process starts (OpenCode's `instructions`
     * in `OPENCODE_CONFIG_CONTENT`): given the path of a file that holds the system prompt (`systemPromptFile`) and the environment the process would start with, the variables
     * to add so that the configuration names the file, and `undefined` when the environment cannot carry it (the person's own configuration there is not an object of JSON).
     * The environment is made for each launch, and a launch is a session (a new one, or a resume in a new process), so the prompt is with the agent in each; the file may
     * not be written (no data directory, a disk error), and the prompt then goes in front of the first message as for an agent with no channel. Never a write to the person's files.
     */
    systemPromptEnv?: (file: string, env: Readonly<Record<string, string>>) => Record<string, string> | undefined;
    /** The agent's own switches, shown with its account. */
    settings?: AgentSettingSpec[];
    /**
     * The tokens the agent compacts its conversation at (`AgentInfo.contextLimit`): Clowdy's default for it, and what it is started with for a number (`auto` adds nothing). Absent for an
     * agent that takes no such limit.
     */
    contextLimit?: { default: ContextLimit; effect: (tokens: number) => SettingEffect };
    /**
     * A folder of its own for what the agent keeps between runs (its settings, its session history and, for Cursor, the model every later process
     * starts on): `env` is the variable that moves it, `dir` its name under the daemon's data folder, `platforms` where moving it is verified to
     * leave the login alone (anywhere else the agent runs in the person's own folder, as before). Choosing a model for a run changes that default,
     * so without this a run of Clowdy would change the person's own agent. Only runs use it: reads of the account and the sign-in are the person's own.
     */
    isolation?: { env: string; dir: string; platforms: NodeJS.Platform[] };
    /** The `_meta` of the client capabilities in `initialize`: what this agent needs to hear to offer its full options (Cursor lists a model's effort only to a client that says it can show one). */
    clientMeta?: Record<string, unknown>;
    /**
     * Refuse a run, before its prompt, when it names a model that the session does not advertise: a new session and a resumed one alike, since a session that does not list its models cannot show
     * that it runs the model that is selected now (the person may have changed it since the last turn). A run that names no model is not affected. The cost is an agent whose resume answer leaves out
     * its model option: a chat with a selected model cannot continue on it, unless `resumeModelConfigId` can confirm the model.
     */
    strictModelSelection?: boolean;
    /**
     * ACP v1 only, on a resumed session whose answer lists no models (no model option and no legacy models), for an agent with `strictModelSelection`: the id of the config option to set to the
     * selected model. The run goes on only when the answer to that change shows an option of that id and category `model` that is on the selected model and lists it. Anything else (no option, another
     * model, a refusal of the value) ends the run before its prompt, as a model that is not offered does. A new session and an agent without this are not affected.
     */
    resumeModelConfigId?: string;
    /** The agent has an image tool of its own, so Clowdy does not offer it `image_generate`. */
    ownImages?: true;
    /** ACP v1 only: how the calls of the agent's own image tool are recognized, and where their images are, for an agent that sends no image content (`NativeImages`). */
    nativeImages?: import('./native-images').NativeImageAdapter;
    /** Provider-specific ACP v1 child-session wire extension. */
    v1Subagents?: import('./v1-subagents').V1SubagentAdapter;
    /** Cancel provider-specific requests that cannot be represented faithfully by Clowdy's approval UI. */
    cancelPermissionRequest?: (request: import('./permission').PermissionParams) => boolean;
    /** The message that makes the agent compact its conversation (verified: both report it as a "Compact conversation" tool call and a smaller context). Absent when it has none. */
    compact?: string;
    /**
     * How long the agent's provider keeps the prompt it has read, in milliseconds, counted from the last request (`AgentInfo.promptCacheTtlMs`). Declared by the
     * provider module from what its vendor documents; absent when the vendor does not say, and clients then claim nothing about the cache.
     */
    promptCacheTtlMs?: number;
    /** The variables a person most likely puts in this agent's Environment box, as `KEY=VALUE` lines (`AgentInfo.envExample`). */
    envExample?: string;
    /** The ACP version the engine speaks to the agent: `v1` unless set. */
    protocol?: AgentProtocol;
    /** This adapter has been verified to forward MCP form elicitation to its ACP client. */
    elicitation?: boolean;
    /**
     * The agent starts no turn of its own to report background work that ended (a command or a sub-agent): its app-server has nothing that wakes a thread
     * when one ends, so the model would never learn of it and its run would end with the work unreported. Set, the runtime tells the agent: when the last
     * item has left the background list and the session is idle, it sends one note through `send` ("Background command finished: ...") and the agent
     * reports in a turn of that note's own, and the layer does not wait `BACKGROUND_REPORT_MS` for a report that never comes. Unset for an agent that
     * reports by itself (Claude Code starts a report turn). Only means something for an agent whose protocol reports background work (`v2`).
     */
    wakesOnBackgroundEnd?: boolean;
    /**
     * The app may offer Fork and Edit for chats of this agent: its adapter copies a session at a message through `session/fork` with the fork point in
     * `_meta.jetbrains.air.fork` (`{ version: 1, messageId }`, read from any client; `session/fork` itself is an unstable method of ACP), and it tells
     * the message ids a point is made of. Set only after a real check against the pinned adapter/binary, and rerun it on updates.
     */
    fork?: boolean;
    /**
     * This ACP v1 agent accepts mid-turn steering through a concurrent `session/prompt`: sending a new prompt settles the previous
     * `session/prompt` request immediately (`end_turn`) and transfers turn completion to the steer prompt without ending active tool calls.
     * Ignored when the agent advertises `_meta.steering.supported`, which uses `_session/steering`.
     */
    promptSteer?: boolean;
    /**
     * How the agent reaches the task tools: `cli` (the default) gives it `clowdy task get|list|create|update` in its shell, like the thread commands; `mcp` names them
     * in the MCP server of its session instead. Both run the same tool through the tool bridge, so the choice is only about which door an agent can use: set `mcp`
     * only after a real check shows that the shell route fails for the agent or needs a person's approval on every call (`.briefback/task-cli/research/real-agents.md`).
     */
    taskTools?: TaskChannel;
    /**
     * How the agent reaches the work-plan checklist tool (`plan_update`): `mcp` (the default) exposes it on the session's MCP server; `cli` exposes `clowdy plan update`
     * in its shell instead (used where `mcpServers` is ignored or requires disk approval, such as Pi and Cursor).
     */
    planTools?: TaskChannel;
}

/** What an agent starts with that a role's context choice can change: its environment and the `_meta` of its session requests. */
export interface RoleContextStart {
    env: Record<string, string>;
    sessionMeta?: Record<string, unknown>;
}

/**
 * How a delegation role's context policy (`DelegationContextPolicy`, and legacy `DelegationAgentContext`) reaches an agent, declared by its provider module for the parts its adapter was
 * checked to apply (`AgentRoleContextSupport` tells clients). Each part only takes away from what the agent loads: permissions, hooks, policy and the
 * runtime's own MCP server stay as they are.
 */
export interface RoleContextAdapter {
    /** The list of the agent's skills can be left out of a session. */
    skillCatalog?: boolean;
    /**
     * The optional MCP servers can be left out. `select`: a legacy selection can also keep some of the person's own servers by name; `none`: only all of
     * them can be left out.
     */
    mcpServers?: 'select' | 'none';
    /** For a person: what stays loaded when the optional servers are left out, for an agent that cannot leave out all of them. */
    note?: string;
    /**
     * The start with `context` applied; only parts declared above are ever passed. `env` is the whole environment the process would get (the daemon's
     * own with the agent's on top), for what the agent reads from it. A refusal when the start cannot carry the choice: the turn does not start then.
     */
    apply: (
        start: RoleContextStart,
        context: { skillCatalog?: false; mcpServers?: string[] },
        env: Readonly<Record<string, string | undefined>>
    ) => RoleContextStart | { refused: string };
}

/** The two doors to the runtime's task tools (`AgentSpec.taskTools`). */
export type TaskChannel = 'cli' | 'mcp';

/** An agent the user added: any command that speaks ACP on stdio. */
export interface CustomAgent {
    id: string;
    name: string;
    command: string;
    args: string[];
    env?: Record<string, string>;
    /** The door to the task tools (`AgentSpec.taskTools`), written in `agents.json` by a person whose agent cannot use the shell route; the shell when absent. */
    taskTools?: TaskChannel;
    /** The door to the work-plan checklist tool (`AgentSpec.planTools`); MCP when absent. */
    planTools?: TaskChannel;
    /** Set in agents.json after checking that this agent forwards MCP form elicitation. */
    elicitation?: boolean;
}

/** What the user changed about an agent, built-in or custom. */
export interface AgentOverride {
    enabled?: boolean;
    /** Use this program instead of looking for one. */
    path?: string;
    /** Variables to start the agent with, after its own. */
    env?: Record<string, string>;
    /** The values the person chose for the agent's settings (`AgentSettingSpec.id`); one not named has its default. */
    settings?: Record<string, boolean>;
    /** The person's choice of `AgentSpec.contextLimit`: one of `CONTEXT_LIMITS` or `auto`; absent for Clowdy's default. */
    contextLimit?: ContextLimit;
    /** The permission preset the person chose for the agent (`AgentPermissions`); absent when they have not, and the agent then runs on its provider's default. */
    permission?: PermissionPresetId;
}

export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
