import type {
    AgentAccount,
    AgentModels,
    AgentUsage,
    MessageDescriptor,
    PermissionPresetId,
    SignInStatus,
} from '@clowdy/protocol';
import type { AgentSpec, SettingEffect } from '../engine/acp/catalog';
import type { ImageCapability } from './image-run';
import type { ComparisonInput } from './prDescription';
import type { GenerateTarget, Recipe } from './recipe';

/** What a probe needs to look at one agent: the user's program and the environment a run of it would get. */
export interface ProbeContext {
    /** The agent's program as found on this machine. */
    program: string;
    /** The resolved ACP command arguments, for model probes that open an ACP session. */
    args?: string[];
    /** The environment a run of the agent starts with, so a probe sees the account a run would use. */
    env: Record<string, string>;
    /** A neutral working folder: a probe must not load the settings of a project. */
    cwd: string;
    fetch: typeof fetch;
    now: () => number;
    platform: NodeJS.Platform;
    home: string;
    /** Fires when the daemon stops: programs a probe started are ended and a read in flight gives up. */
    signal?: AbortSignal;
}

/** The account half of a read, before the service stamps it with the time. */
export interface SignInRead {
    status: SignInStatus;
    account?: AgentAccount;
    detailMessage?: MessageDescriptor;
    detail?: string;
}

/** What one read of a provider found: who is signed in, and the usage when there is a plan to read. */
export interface ProviderRead {
    signIn: SignInRead;
    usage: AgentUsage;
}

/** What choosing a preset does to one agent. */
export interface PermissionPlan {
    /** The value to set on the agent's `mode` config option (category `mode`) when the preset is a mode of the agent. Absent when the agent has no mode for it. */
    mode?: string;
    /** Refuse to start if the agent does not offer the required permission mode. */
    strictMode?: boolean;
    /** What the agent is started with for the preset: environment or provider-owned data, the same shape a setting's effect has. */
    effect?: SettingEffect;
    /** What Clowdy does with the agent's permission requests: `ask` puts them to the person, `allow` answers every one with its allow option. */
    answer: 'ask' | 'allow';
}

/**
 * The permission presets a provider can honour and what each does to its agent. The core never branches on an agent id: it reads this. An agent
 * whose provider has no `permissions` gets the generic pair (`providers/permissions.ts`).
 */
export interface PermissionSupport {
    /** In menu order; each with this agent's own words for what the preset does. */
    presets: readonly { id: PermissionPresetId; descriptionMessage?: MessageDescriptor; description: string }[];
    apply(preset: PermissionPresetId): PermissionPlan;
}

/**
 * The CLI's own updater, which the person starts with a button for a copy Clowdy did not install (Clowdy's own copies in `provider-clients/<id>` are replaced
 * by a newer release instead, `managedNpm`). The CLI knows how it was installed: it updates itself, or says which package manager to ask.
 */
export interface ProviderUpdater {
    /** The arguments after the program: `['update']`. Only listed once the CLI's `--help` or its vendor's documentation shows the command. */
    args: readonly string[];
    /**
     * The CLI's own check for a newer version, when it has one that downloads and changes nothing (`grok update --check --json`). It decides whether the card offers
     * the update for a copy the person installed, in place of `latestRelease`, because the CLI knows its own channel. Without it, `latestRelease` says (or nothing does:
     * the card then offers the update without knowing).
     */
    check?: {
        args: readonly string[];
        /** What the program printed, as a check; `undefined` when it is not an answer. */
        read(output: string): UpdateCheck | undefined;
    };
}

/** What a CLI's own check found: the newest version it can install, and whether that one is newer than the installed copy. */
export interface UpdateCheck {
    latestVersion: string;
    updateAvailable: boolean;
}

/**
 * The vendor's documented one-line installer (`curl -fsSL <url> | bash`), run when the person presses Install and Clowdy cannot make its own copy from npm (no
 * package, or one that needs install scripts, or a setting that forbids it). The daemon fetches the script itself, over https from this address only, and runs
 * it with the shell named here; nothing the person typed is ever part of it. Only listed for an installer that asks nothing when its input is closed.
 */
export interface ProviderInstaller {
    url: string;
    shell: 'bash' | 'sh';
    /** Given to the script, as `bash -s -- <args>` would: `--non-interactive` where the vendor documents it. */
    args?: readonly string[];
    /** Run this even where Clowdy could make its own copy from npm: the package needs a setup script, and the vendor's copy updates itself where Clowdy's cannot. */
    preferred?: boolean;
    /** What a failed run needs from the person, when its last lines do not say so (a package the host lacks): gets all the installer printed; the card shows the answer in their place. */
    explainFailure?(output: string): string | undefined;
}

/** How a login that waits for a pasted code looks from outside: when it is waiting, and what the person is asked for. */
export interface PasteCodeLogin {
    /** What the program prints when it waits for the code (`Paste code here if prompted >`), matched against its output without escape sequences. Without a match the box shows once the link is printed. */
    prompt: RegExp;
    /** What the person is asked to paste, in words that fit after "Paste": `the code the page shows`. */
    hint: string;
}

/** How a provider's agent is run once for a piece of text, with no tools and no session: the arguments of its program and how its answer is read, or code of its own. */
export type TextCapability =
    | { kind: 'process'; recipe: Recipe }
    | {
          kind: 'custom';
          run(
              target: GenerateTarget,
              prompt: string,
              signal: AbortSignal,
              timeoutMs: number,
              beforeStart?: () => void
          ): Promise<string>;
      };

/**
 * Everything the daemon knows about one agent and everything it asks of the agent's vendor, in one object in one module (`providers/<id>.ts`, or
 * `providers/<id>/index.ts` when it has parts), named in `PROVIDERS` (`builtin.ts`), the only registration. An agent whose vendor has nothing to
 * ask is just a `spec`; each method is optional, and the daemon does without the ones a provider does not have.
 */
export interface Provider {
    /** What is known of the agent without asking it: what finds it, how it starts, its settings and flags. */
    spec: AgentSpec;
    /** Official instructions for installing the client in the daemon’s environment. */
    installGuide?: string;
    /** Official instructions for updating an existing installation. */
    updateGuide?: string;
    /** npm package and binary for Clowdy-owned, immutable installs. */
    managedNpm?: {
        package: string;
        binary: string;
        /** Known vendor script run after npm installs with lifecycle scripts disabled. */
        postinstall?: string;
        /** Refuse packages or dependencies that require npm install scripts. */
        requireNoInstallScripts?: boolean;
        /** Minimum Node version required by this provider. */
        minNode?: string;
        /** This release source only describes installations owned by Clowdy. */
        releaseOwnedOnly?: boolean;
        /** Release line for a fresh install, when the provider has incompatible major versions. */
        initialVersion?: string;
        installLabel?: string;
        /** Consequence shown before and after a managed installation. */
        note?: string;
        managedEnv?: Record<string, string>;
        unavailable?(action: 'install' | 'update'): string | undefined;
    };
    /** The vendor's own installer, run for a missing client that has no managed copy to make. */
    installer?: ProviderInstaller;
    /** Official WinGet package ID. */
    wingetPackage?: string;
    /** WinGet must be free to install mandatory machine-scoped dependencies. */
    wingetMachineDependencies?: true;
    /** The vendor's documented PowerShell installer and its unattended options. */
    windowsInstaller?: {
        url: string;
        switches?: readonly string[];
        /** Scriptblock entry points that use LASTEXITCODE for their own final status. */
        reportsExitCode?: true;
    };
    /** Setup instructions specific to the Windows provider. */
    windowsInstallGuide?: string;
    /** Windows executable names when the installer publishes different launchers from Unix. */
    windowsPrograms?: readonly string[];
    /** The CLI's own updater, run for a copy the person installed. */
    updater?: ProviderUpdater;
    /** Fetch the latest stable release; reject when its source cannot be read. */
    latestRelease?(fetcher: typeof fetch, signal: AbortSignal, installedVersion?: string): Promise<string>;
    commitMessage?: TextCapability;
    /**
     * Writes the title of a chat from its first message in a run of its own (`TextGeneration`), for a chat whose agent gave none by the end of its first turn. Only a provider with one
     * can be chosen for `agents.setChatTitleProvider`.
     */
    chatTitle?: TextCapability;
    /** Makes images for the agents that cannot (`ImageGeneration`), each in a run of its own. Only a provider with it can be chosen for `agents.setImageGeneration`. */
    images?: ImageCapability;
    gitTextPriority?: number;
    /** The agent writes text with the model the person set up in it, not one its vendor picks (OpenCode, Pi, Hermes): the person's words go wherever that model is (`AgentInfo.chatTitles.ownModel`). */
    ownModel?: true;
    /** What each run of the agent for text costs the person, in a phrase (`AgentInfo.textNote`): Copilot counts each as a premium request. Shown where they choose the agent. */
    textNote?: string;
    textNoteMessage?: MessageDescriptor;
    pullRequest?:
        | {
              kind: 'repository';
              run(
                  input: ComparisonInput,
                  target: GenerateTarget,
                  signal: AbortSignal,
                  timeoutMs: number
              ): Promise<string>;
          }
        | {
              kind: 'comparison';
              outputLimitIsTooLarge?: boolean;
              run(prompt: string, target: GenerateTarget, signal: AbortSignal, timeoutMs: number): Promise<string>;
          };
    /** Who is signed in and how much of the plan is used. Never throws: a failure is a status and a detail. */
    read?(context: ProbeContext): Promise<ProviderRead>;
    /**
     * The vendor's login, run for the person; the program is the agent's own. On a server (`ProvidersOptions.headless`) the person's browser is on another machine, so a login that
     * ends in a redirect to this host's loopback cannot finish there.
     */
    login?: {
        args: string[];
        /**
         * What a daemon on a server runs instead: the vendor's device-code login (`codex login --device-auth`), which prints a link and a code that any browser can finish.
         * Absent when `args` already work there (the login prints a code to enter, or the program polls for the answer, or it takes a pasted code: `pasteCode`).
         */
        headless?: string[];
        /**
         * The login prints a link, then waits on its standard input for a code the page shows (Claude Code, Antigravity): the card gets a box for it, and what is pasted goes to the
         * program's standard input. That is the only way to finish such a login on a server. A secret: the daemon never keeps it, and the program's own output is cleaned of it
         * before the card sees a word.
         */
        pasteCode?: PasteCodeLogin;
    };
    /**
     * A login the card cannot run (Pi's is a menu inside the program, OpenCode's a wizard) that a terminal on the host can: the card offers Sign in in terminal, which opens one with
     * the program and these arguments already typed. Only for an agent with no `login` here, or none that works on this host.
     */
    terminalLogin?: {
        /** The arguments after the agent's program, as a person would type them; none is a program that opens its own menu (`pi`). */
        args: readonly string[];
    };
    /** How long a read is reused when it did not fail; the service's own default when absent. */
    freshMs?: number;
    /** The models the agent offers on this machine and account. An agent without it has no list Clowdy can read. */
    models?(context: ProbeContext): Promise<AgentModels>;
    /** The permission presets of the agent. Without it the agent offers the generic pair (`ask`, `full`). */
    permissions?: PermissionSupport;
}
