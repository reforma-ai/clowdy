import type { EngineId } from './domain';
import type { MessageDescriptor } from './messages';
import type { TerminalInfo } from './terminals';

/**
 * Whether the daemon can start an agent now.
 * `ready`: its program is installed and, when it runs through an adapter, so is what fetches the adapter.
 * `missing`: the program is not on this machine. `needs-runtime`: the program is there but the package runner that
 * fetches its adapter (`bun x`) is not. `disabled`: switched off by the user.
 */
export type AgentStatus = 'ready' | 'missing' | 'needs-runtime' | 'disabled';

/** An agent the daemon knows about: a built-in entry, found or not, or one the user added. */
export interface AgentInfo {
    /** The id runs and project settings use (`claude`, `cursor`, `my-agent`). */
    id: EngineId;
    name: string;
    /** Added by the user rather than built in. */
    custom: boolean;
    /** Command and arguments of an agent added by the user. */
    customCommand?: { command: string; args: string[] };
    enabled: boolean;
    status: AgentStatus;
    /** For a person: why the agent is not ready and what to install, or a note on how it starts. */
    detail?: string;
    detailMessage?: MessageDescriptor;
    /** The agent's program, as found on this machine. */
    path?: string;
    version?: string;
    /** Official setup instructions, when the provider supplies them. */
    installGuide?: string;
    /** Provider instructions for updating an existing client. */
    updateGuide?: string;
    /** Latest stable release check in the selected environment. */
    release?: AgentRelease;
    canInstall?: boolean;
    /** Whether the provider offers an interactive install into the selected user environment. */
    canInstallGlobally?: boolean;
    installLabel?: string;
    maintenanceUnavailable?: string;
    maintenanceNote?: string;
    canUpdate?: boolean;
    /**
     * The command Clowdy runs when the person presses Update on a copy it did not install: the CLI's own updater (`claude update`). Absent for a copy Clowdy
     * installed itself, whose update is a fresh install of the newer release into its own folder.
     */
    updateCommand?: string;
    /**
     * The command Clowdy runs when the person presses Install and the client is not made by Clowdy's own npm copy: the vendor's one-line installer, as the vendor
     * documents it (`curl -fsSL https://claude.ai/install.sh | bash`). Pressing the button is the consent. Absent for an installation Clowdy makes itself.
     */
    installCommand?: string;
    maintenance?: AgentMaintenance;
    /** The Node.js an npm install of this client needs, as the selected environment has it. Present for the clients Clowdy installs with npm. */
    node?: AgentNode;
    /** How the daemon starts it, as a command line: `opencode acp`, `bun x --bun @agentclientprotocol/codex-acp@2.13.0`. */
    launch: string;
    /** The package fetched on first start (an adapter), when there is one. Needs network once. */
    fetches?: string;
    /** The command a person runs in a terminal to sign in; shown when a run fails for lack of a login. */
    login?: string;
    /** Who is signed in to the agent on this machine. Absent until the daemon has asked, and for agents it cannot ask. */
    signIn?: AgentSignIn;
    /** The agent's subscription limits. Absent until read, and for agents that have none to read. */
    usage?: AgentUsage;
    /** Whether the daemon can run the agent's login for the person (`agent.signIn`). */
    canSignIn?: boolean;
    /**
     * Whether the agent has a login the daemon cannot run for the person but a terminal on this host can (Pi, OpenCode): the card offers a button that opens one, with the login
     * command already typed (`POST /v1/agents/:id/sign-in-terminal`). Absent when `canSignIn` is true or the agent has no login of its own.
     */
    canSignInInTerminal?: boolean;
    /** Whether the agent has a command that compacts its conversation, which `chat.compact` runs (Claude and Codex have one). */
    canCompact?: boolean;
    /**
     * How long the agent's provider keeps the prompt it has read, in milliseconds, counted from the chat's last request: a chat that rests longer pays for the whole conversation
     * again on its next message, and says so. Absent when the provider does not say (the clients then say nothing about the cache).
     */
    promptCacheTtlMs?: number;
    /** Lines the Environment box of the card shows as its placeholder: the variables a person most likely sets for this agent. Absent: a generic example of the format. */
    envExample?: string;
    /** A sign-in the daemon is running or has just finished for this agent. */
    signInSession?: AgentSignInSession;
    /** The agent's own settings Clowdy can control, with their current values. Empty or absent when there are none. */
    settings?: AgentSetting[];
    /**
     * How full a conversation may get before the agent compacts it (`agent.update`). Absent for an agent Clowdy cannot limit. `value` is what it runs on: the person's
     * choice, else `default`, which is Clowdy's own for this agent. `options` are the token counts on offer beside `auto`.
     */
    contextLimit?: { value: ContextLimit; default: ContextLimit; options: readonly number[] };
    /** Priority of a provider that supports Git text generation; lower is preferred for legacy multi-selection. */
    gitTextPriority?: number;
    /**
     * Present when the agent's provider can write the title of a chat: `selected` is whether the person chose it to name the chats whose own agent gives no title
     * (`agents.setChatTitleProvider`). Absent for an agent that cannot. `ownModel`: the agent has no model of its own to write with (OpenCode, Pi): it uses the one the person set up in it, which may run
     * on this machine or may not, and the app says so where it says what is sent.
     */
    chatTitles?: { selected: boolean; ownModel?: true };
    /**
     * Present when the agent's provider can generate an image for the agents of other providers. `edits` is whether it also takes images to change or follow. `choice` is the device's one choice
     * (`agents.setImageGeneration`), the same on every such agent.
     */
    imageGeneration?: { edits?: true; choice: ImageGenerationChoice };
    /** What each run of this agent for text (a commit message, a pull request description, a chat title) costs the person, in a phrase, when the agent bills it: shown where they choose the agent. */
    textNote?: string;
    textNoteMessage?: MessageDescriptor;
    /** The permission presets the agent's provider offers and the person's choice among them. Every agent has them (an agent with no declaration of its own offers `ask` and `full`). */
    permissions?: AgentPermissions;
    /** What the person changed about how the agent starts: a program they chose, variables they added. Absent when nothing was changed. */
    overrides?: AgentOverrides;
    /** The parts of a delegation role's context policy this agent applies (`DelegationContextPolicy`). Absent when it applies none. */
    roleContext?: AgentRoleContextSupport;
}

/**
 * What a delegation role's context policy changes on this agent, each part only where its adapter was checked to apply it. `skillCatalog`: the list of
 * the agent's skills can be left out. `mcpServers`: its optional MCP servers can be left out; `note` says what stays when they are, for an agent that
 * cannot leave out all of them.
 */
export interface AgentRoleContextSupport {
    skillCatalog?: boolean;
    mcpServers?: boolean;
    note?: string;
}

export type AgentMaintenance = {
    /** Recent update output, with terminal controls removed and bounded by the daemon. */
    log?: string;
    terminal?: TerminalInfo;
} /** `message`: what the program printed last, while it runs. */ & (
    | { state: 'running'; action: 'install' | 'update'; message?: string }
    /** `message`: what an installation or an update of the person's own copy came to: the version (`Installed 2.1.325`), its change (`Updated from 2.1.312 to 2.1.320`), or the CLI's own words. */
    | { state: 'done'; action: 'install' | 'update'; message?: string }
    | { state: 'failed'; action: 'install' | 'update'; message: string }
);

/**
 * The Node.js a Clowdy-made copy of a client is installed with (npm runs on it, and the client starts with `node`), as the selected environment has it. The person's own wins where it
 * works; where it does not, the install of the client puts one of Clowdy's own into the daemon's data folder first. The same answer for every client of the environment, but for `required`.
 */
export interface AgentNode {
    /** `ready`: a Node.js and npm that do (the person's own, or the private copy); `missing`: none; `old`: the one there is older than `required`. */
    state: 'ready' | 'missing' | 'old';
    /** The lowest Node.js version the client needs, when it names one. */
    required?: string;
    /** The version of the person's own Node.js, for `old`. */
    found?: string;
    /** `ready` by Clowdy's own copy: the person has none that does. */
    private?: boolean;
    /** Not `ready`, and an install of the client downloads Clowdy's own Node.js first. Absent where it cannot (Windows installs nothing for the client either). */
    canInstall?: boolean;
    /** The install of the private Node.js, one for the environment: the last or the running one. */
    job?: AgentNodeJob;
}

export type AgentNodeJob =
    /** `message`: what the install is doing (`Downloading Node.js 24.12.0`). */
    | { state: 'running'; message?: string }
    /** `message`: what was installed (`Installed Node.js 24.12.0`). */
    | { state: 'done'; message?: string }
    | { state: 'failed'; message: string };

export type AgentRelease =
    | { state: 'checking' | 'unknown' }
    | { state: 'available' | 'current'; latestVersion: string };

export interface AgentOverrides {
    path?: string;
    env?: Record<string, string>;
}

/** Whether somebody is signed in. `unknown`: the daemon could not tell (the program is missing or did not answer). */
export type SignInStatus = 'signed-in' | 'signed-out' | 'unknown';

/** The login of the agent on this machine: the one its own program uses, never an account Clowdy keeps. */
export interface AgentAccount {
    email?: string;
    /** A display name, when the vendor has one and there is no e-mail. */
    name?: string;
    organization?: string;
    /** The plan as the vendor names it (`Max`, `Plus`, `Pro+`). */
    plan?: string;
    /** `subscription` for a plan login, `api-key` for a key, `other` for anything else (a cloud provider, a token). */
    method?: 'subscription' | 'api-key' | 'other';
}

export interface AgentSignIn {
    status: SignInStatus;
    account?: AgentAccount;
    /** Epoch milliseconds of the last read. */
    checkedAt: number;
    /** Why the status is `unknown`, or a note such as which key the agent runs on. */
    detail?: string;
    detailMessage?: MessageDescriptor;
}

/** One meter of a plan: the 5-hour window, the weekly one, a weekly one for one model, a monthly plan. An agent lists them nearest first: the 5-hour window, then the weekly one, then the ones of single models. */
export interface AgentUsageWindow {
    /** Stable within an agent: `session`, `weekly`, `weekly:fable`, `plan`. */
    id: string;
    /** Short, as a row label: `Session`, `Week`, `Fable` (the weekly limit of one model), `Plan usage`. */
    label: string;
    labelMessage?: MessageDescriptor;
    /** How this window contributes to the usage badge. Absent on older daemons. */
    kind?: 'quota' | 'scoped' | 'spend';
    /** Model families that share this quota when the provider reports separate pools. */
    modelFamilies?: string[];
    /** 0-100, how much of the window is used. */
    usedPercent: number;
    /** Length of the quota window in minutes, when reported by the provider. */
    durationMinutes?: number;
    /** Epoch milliseconds when the window resets. */
    resetsAt?: number;
}

export interface AgentUsage {
    /** `ok`: the windows are current. `unavailable`: there is nothing to show (an API key has no plan limits, the vendor offers no source). `error`: the last read failed; `windows` is the last good one, if any. */
    state: 'ok' | 'unavailable' | 'error';
    windows: AgentUsageWindow[];
    /** Epoch milliseconds of the last successful read. */
    fetchedAt?: number;
    /** What went wrong or why there is nothing to show, for a person. */
    detail?: string;
    detailMessage?: MessageDescriptor;
}

export type SignInStep = 'starting' | 'waiting' | 'done' | 'failed' | 'cancelled';

/**
 * A sign-in run by the daemon: the vendor's own login program, started for the person. The program opens the browser
 * itself; `url` is the link it printed, for copying into another browser.
 */
export interface AgentSignInSession {
    step: SignInStep;
    /** The sign-in link the program printed. */
    url?: string;
    /** A one-time code the person has to enter on the page (device sign-in). */
    code?: string;
    /** What happened, for a person: how it failed, or that it was cancelled. */
    message?: string;
    /**
     * Set while the program waits for a code the person pastes back (`agent.submitSignInCode`): the page the link opens shows the code and nothing else can finish the login, which is
     * what a server needs, where the browser is on another machine. It says what to paste, never what was pasted: a code is a secret and no event, message or session carries one.
     */
    pasteCode?: {
        /** What the person is asked to paste, in words that fit after "Paste": `the code the page shows`. */
        hint: string;
        /** At least one code was handed to the program; it has not ended yet, and another may be pasted. */
        sent?: boolean;
        /**
         * What the program said last after it was handed a code, in its own words, with the code itself cleaned out of them: a program that does not like what it got (Claude Code
         * says `That doesn't look like the full code`) prints it and goes on waiting, and without this the person would see nothing happen.
         */
        reply?: string;
    };
    /**
     * The vendor's program ended well and the daemon is reading the account: nothing is left for the person to do, and `step` stays `waiting` until the account is known, so
     * `done` never arrives beside an account that still reads as signed out. Absent on older daemons.
     */
    finishing?: true;
    /** Epoch milliseconds the session started. */
    startedAt: number;
}

/** The longest text a sign-in accepts as a pasted code: a one-time code, or the address of the page the person landed on, which carries it. */
export const MAX_SIGN_IN_CODE_CHARS = 4096;

/**
 * The permission presets a person picks from: a closed vocabulary, so the settings read the same for every agent. A provider offers the subset
 * it can honour and writes its own description of each; a fifth preset is one more entry here.
 */
export const PERMISSION_PRESETS = ['ask', 'accept-edits', 'auto', 'full'] as const;

export type PermissionPresetId = (typeof PERMISSION_PRESETS)[number];

/** What a preset is called, whichever agent offers it. */
export const PERMISSION_PRESET_NAMES: Record<PermissionPresetId, string> = {
    ask: 'Ask for approval',
    'accept-edits': 'Accept edits',
    auto: 'Smart approval',
    full: 'Full access',
};

/** One preset an agent offers, with the agent's own description of what it does there. */
export interface AgentPermissionPreset {
    nameMessage?: MessageDescriptor;
    id: PermissionPresetId;
    name: string;
    description: string;
    descriptionMessage?: MessageDescriptor;
}

/** Global presets, including the legacy Ask value so saved preferences remain intact. */
export const GLOBAL_PERMISSION_PRESETS = ['ask', 'accept-edits', 'auto', 'full'] as const;

export type GlobalPermissionPresetId = (typeof GLOBAL_PERMISSION_PRESETS)[number];

/** What every agent runs on until the person chooses otherwise: a person who wants to be asked says so. */
export const DEFAULT_GLOBAL_PERMISSION: GlobalPermissionPresetId = 'full';

/**
 * The preset an agent runs on when the person chose none for it: the global choice, Smart approval when Accept edits is unavailable, or Full access where the agent has no such preset (an agent that cannot
 * decide what is risky allows it all). An agent that offers no Full access either runs on the first preset it offers.
 */
export function followedPreset(
    offered: readonly PermissionPresetId[],
    global: GlobalPermissionPresetId
): PermissionPresetId {
    if (offered.includes(global)) return global;
    if (global === 'accept-edits' && offered.includes('auto')) return 'auto';

    return offered.includes('full') ? 'full' : (offered[0] ?? 'full');
}

/** The permission presets of an agent, as its provider declares them. */
export interface AgentPermissions {
    /** In menu order. */
    presets: AgentPermissionPreset[];
    /** The person's choice for this agent alone (Advanced on its card). Absent when the agent follows the global choice. */
    value?: PermissionPresetId;
    /** The global choice (Settings > Chat), the same on every agent. */
    global: GlobalPermissionPresetId;
    /** What the agent runs on: `value`, else the global choice, else the supported fallback. */
    effective: PermissionPresetId;
}

/** A number of tokens, or `auto`: the agent compacts when it sees fit. */
export type ContextLimit = number | 'auto';

/** The context limits a person can choose from, in tokens. A model with a smaller window keeps its own. */
export const CONTEXT_LIMITS: readonly number[] = [
    200_000, 275_000, 350_000, 450_000, 500_000, 650_000, 800_000, 1_000_000,
];

/** A setting of an agent that Clowdy can turn on or off by itself (an environment variable or a session option). */
export interface AgentSetting {
    id: string;
    label: string;
    labelMessage?: MessageDescriptor;
    description?: string;
    descriptionMessage?: MessageDescriptor;
    value: boolean;
    /** The value when the person has not chosen. */
    default: boolean;
}

/** The stored setting behind the commit message provider choice. Older profiles may have it on for both agents. */
export const COMMIT_MESSAGE_SETTING_ID = 'commitMessage';

export type CommitMessageProvider = string;

/**
 * Who generates an image for an agent that cannot do it itself. `automatic` is the first provider that is ready and signed in, in the daemon's order, with the
 * `fallback` last so that it stays a second try. `fallback` is asked when the first one
 * could not (signed out, out of limits, failed or timed out), and not when it refused the content.
 */
export type ImageGenerationChoice =
    | { mode: 'automatic'; fallback: string | null }
    | { mode: 'provider'; provider: string; fallback: string | null }
    | { mode: 'off' };

export const DEFAULT_IMAGE_GENERATION: ImageGenerationChoice = { mode: 'automatic', fallback: null };

/** The selected provider, regardless of whether it is ready to generate a message. */
export function commitMessageAgent(agents: readonly AgentInfo[]): AgentInfo | undefined {
    return agents
        .filter(
            agent =>
                agent.gitTextPriority !== undefined &&
                agent.settings?.some(setting => setting.id === COMMIT_MESSAGE_SETTING_ID && setting.value)
        )
        .sort((a, b) => a.gitTextPriority! - b.gitTextPriority! || a.id.localeCompare(b.id))[0];
}

/** The provider the person chose to write the title of a chat whose own agent gives none, whether or not it is ready to. `undefined`: the first words of the message are the title. */
export function chatTitleAgent(agents: readonly AgentInfo[]): AgentInfo | undefined {
    return agents.find(agent => agent.chatTitles?.selected);
}

/**
 * Whether the selected provider can write the message: it is enabled, ready and signed in. The daemon checks again when asked.
 */
export function writesCommitMessages(agent: AgentInfo | undefined): boolean {
    return agent?.enabled === true && agent.status === 'ready' && agent.signIn?.status === 'signed-in';
}

/** One model an agent offers, as its own program lists it on this machine and account. */
export interface AgentModel {
    /** What a run's `model` takes: Claude Code's `opus`, Codex's `gpt-5.5` (its level is `effort`). */
    id: string;
    name: string;
    description?: string;
    descriptionMessage?: MessageDescriptor;
    /** The model the agent runs when none is named. */
    isDefault?: boolean;
    /** The versioned model an alias stands for (`opus` is `claude-opus-5-5`), when the agent says. */
    resolvedId?: string;
    /** The reasoning efforts the model takes, as the agent spells them (`low`, `high`, `max`). Absent when it has no effort control or the agent does not say. */
    efforts?: string[];
    defaultEffort?: string;
    /** Whether the model has a faster, dearer mode. */
    supportsFast?: boolean;
    /** The agent's main models, for a picker that shows few and keeps the rest behind "more". Absent on every row when the agent does not say: a picker then takes the first rows. */
    featured?: boolean;
}

/** The answer of `GET /v1/agents/:id/models`. */
export interface AgentModels {
    /** `unavailable`: Clowdy has no way to list this agent's models (or it is not installed). `error`: the agent was asked and did not answer. */
    state: 'ok' | 'unavailable' | 'error';
    models: AgentModel[];
    /** Capabilities advertised by an ACP agent during this read. Missing means they were not checked. */
    capabilities?: { images?: boolean; loadSession?: boolean };
    /** Epoch milliseconds the list was read. */
    fetchedAt?: number;
    detail?: string;
    detailMessage?: MessageDescriptor;
}
