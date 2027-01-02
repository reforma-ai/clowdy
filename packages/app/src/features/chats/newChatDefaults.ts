import { LAST_USED } from '@clowdy/protocol';
import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

import type { AutopilotLevel, ChatMode, ChatWorkspaceChoice } from '@clowdy/protocol';

const ENGINE_KEY = 'clowdy:new-chat-engine';
const MODE_KEY = 'clowdy:new-chat-mode';
const LEVEL_KEY = 'clowdy:new-chat-autopilot-level';
const WORKTREE_KEY = 'clowdy:new-chat-worktree';

export const AUTOMATIC_AGENT = '~automatic';

export type NewChatWorktree = 'last' | 'current' | 'main' | 'new';
const WORKTREES: readonly NewChatWorktree[] = ['last', 'current', 'main', 'new'];

const MODES: readonly ChatMode[] = ['autopilot', 'default'];
const LEVELS: readonly AutopilotLevel[] = ['off', 'safe', 'full'];

/**
 * What a new chat starts with (Settings > Chat > New chats). The message box applies these preferences to the chats the person starts.
 */
export class NewChatDefaults {
    agent: string | undefined;
    mode: ChatMode | undefined;
    autopilotLevel: AutopilotLevel | undefined;
    worktree: NewChatWorktree = 'last';
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.reload();
        makeAutoObservable(this);
    }

    reload(): void {
        const engine = readStored(this.#storage, ENGINE_KEY);
        const mode = readStored(this.#storage, MODE_KEY);
        const level = readStored(this.#storage, LEVEL_KEY);

        this.agent = typeof engine === 'string' && engine !== '' ? engine : undefined;
        const parsedLevel = LEVELS.find(choice => choice === level);
        const parsedMode =
            mode === null || level === null ? undefined : (MODES.find(choice => choice === mode) ?? 'autopilot');
        this.autopilotLevel =
            parsedLevel ?? (parsedMode === 'default' ? 'off' : parsedMode === 'autopilot' ? 'safe' : undefined);
        this.mode =
            this.autopilotLevel === undefined ? parsedMode : this.autopilotLevel === 'off' ? 'default' : 'autopilot';
        this.worktree = WORKTREES.find(choice => choice === readStored(this.#storage, WORKTREE_KEY)) ?? 'last';
    }

    get engine(): string | undefined {
        return this.agent === LAST_USED ? undefined : this.agent;
    }

    get balanceProviders(): boolean {
        return this.agent === undefined;
    }

    setEngine(agent: string | undefined): void {
        this.agent = agent === AUTOMATIC_AGENT ? undefined : agent;
        writeStored(this.#storage, ENGINE_KEY, this.agent ?? null);
    }

    setMode(mode: ChatMode | undefined): void {
        this.mode = mode;
        this.autopilotLevel = mode === undefined ? undefined : mode === 'default' ? 'off' : 'safe';
        writeStored(this.#storage, MODE_KEY, mode ?? null);
        writeStored(this.#storage, LEVEL_KEY, this.autopilotLevel ?? null);
    }

    setAutopilotLevel(level: AutopilotLevel | undefined): void {
        this.autopilotLevel = level;
        this.mode = level === undefined ? undefined : level === 'off' ? 'default' : 'autopilot';
        writeStored(this.#storage, LEVEL_KEY, level ?? null);
        writeStored(this.#storage, MODE_KEY, this.mode ?? null);
    }

    setWorktree(worktree: NewChatWorktree): void {
        this.worktree = worktree;
        writeStored(this.#storage, WORKTREE_KEY, worktree);
    }
}

export const newChatDefaults = new NewChatDefaults(browserStorage());
followPreferences([ENGINE_KEY, MODE_KEY, LEVEL_KEY, WORKTREE_KEY], () => newChatDefaults.reload());

/** Default workspace for a new chat when no prior worktree applies: a new worktree unless Folder checkout is configured. */
export function fallbackNewChatWorkspace(
    preference: NewChatWorktree = newChatDefaults.worktree
): ChatWorkspaceChoice | null {
    return preference === 'main' ? null : { mode: 'new' };
}

/** The app-wide choice; the composer applies its own fallbacks and a draft's explicit choice. */
export function startingChoice(app: {
    engine?: string;
    balanceProviders?: boolean;
    mode?: ChatMode;
    autopilotLevel?: AutopilotLevel;
}): {
    engine?: string;
    balanceProviders?: boolean;
    mode?: ChatMode;
    autopilotLevel?: AutopilotLevel;
} {
    return {
        ...(app.engine !== undefined && { engine: app.engine }),
        ...(app.balanceProviders && { balanceProviders: true }),
        ...(app.mode !== undefined && { mode: app.mode }),
        ...(app.autopilotLevel !== undefined && { autopilotLevel: app.autopilotLevel }),
    };
}
