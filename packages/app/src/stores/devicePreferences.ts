import {
    branchPrefixProblem,
    DEFAULT_ARCHIVE_RETENTION,
    DEFAULT_BRANCH_PREFIX,
    DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
    DEFAULT_WORKTREE_CLEANUP_DELAY,
} from '@clowdy/protocol';
import { compareStructural, makeAutoObservable, reaction, runInAction, toJS } from 'mobx';

import { gitAutoSyncOf } from '../features/changes/gitAutoSync';
import { gitSmartModeOf } from '../features/changes/gitSmartMode';
import {
    currentPullRequestAttribution,
    savePullRequestAttribution,
} from '../features/changes/sourceControlPreferences';
import { worktreeCleanupOf } from '../features/changes/worktreeCleanup';
import { branchPrefix } from '../features/chats/branchPrefix';
import { type AccountPreferences, accountPreferences, isSame } from './accountPreferences';
import { followPreferences, offerPreference } from './followedPreferences';
import { browserStorage, readStored, writeStored } from './storage';

import type {
    ArchiveRetention,
    AutopilotLevel,
    AutopilotLevelProfiles,
    DelegationSettings,
    GitAutoUpdateInterval,
    ReleaseChannel,
    WorktreeCleanupDelay,
    WorktreeStart,
} from '@clowdy/protocol';
import type { DesktopBridge } from '../bridge/bridge';
import type { CommandInput } from '../daemon/transport';
import type { DaemonSession } from './DaemonSession';
import type { RootStore } from './RootStore';

/** The system skill that teaches agents to draw widgets in their answers. */
export const WIDGETS_SKILL = 'clowdy:chat-widgets';

type Profiles = Partial<AutopilotLevelProfiles>;

/** The choices of the person that daemons act on, by name. */
export interface DevicePreferenceValues {
    delegation: DelegationSettings;
    autopilotProfiles: Profiles;
    worktreeStart: WorktreeStart;
    branchPrefix: string;
    pullRequestAttribution: boolean;
    gitAutoSync: boolean;
    gitSmartMode: boolean;
    gitAutoUpdateInterval: GitAutoUpdateInterval;
    worktreeCleanupDelay: WorktreeCleanupDelay;
    archiveRetention: ArchiveRetention;
    chatWidgets: boolean;
    releaseChannel: ReleaseChannel;
}
type Name = keyof DevicePreferenceValues;

interface DevicePreference<T> {
    /** Where the account's choice is kept here. Its name in the account is the part after `clowdy:`. */
    key: string;
    /** What a daemon does without a choice. It is not one to give to the account. */
    unset: T;
    /** What a device has, or `undefined` when it cannot tell. */
    read: (root: RootStore, session: DaemonSession) => Promise<T | undefined> | T | undefined;
    /** Throws when the device does not take it. */
    write: (root: RootStore, session: DaemonSession, value: T) => Promise<unknown>;
    /** The daemon puts it together with what it has, so it is sent without a look at that. */
    isMerged?: boolean;
    /** The part that may leave the device. */
    share?: (value: T) => T;
}

async function command(root: RootStore, session: DaemonSession, input: CommandInput): Promise<unknown> {
    const result = await root.commandFor(session.gatedTransport, input);
    if (!result.ok) throw new Error(result.error.message);
    return result.data;
}

/** The desktop app that updates this computer, its daemon included. A server updates itself. */
const appOf = (root: RootStore, session: DaemonSession) =>
    session === root.primarySession ? window.desktop : undefined;

/** The switch this app was asked for last. It ends one, with its look for updates, before the next, and reports the old channel until then. */
let lastSwitch: { channel: ReleaseChannel } | undefined;

/** Has this app follow `channel`. It settles after the look for updates, which may take minutes or fail offline. The app has kept the channel by then. */
export async function switchAppChannel(app: DesktopBridge, channel: ReleaseChannel): Promise<void> {
    const request = { channel };
    lastSwitch = request;
    try {
        await app.setReleaseChannel?.(channel);
    } finally {
        if (lastSwitch === request) lastSwitch = undefined;
    }
}

/** The channel this app is on or on its way to, or `undefined` in a build that cannot change it. */
async function channelOfApp(app: DesktopBridge): Promise<ReleaseChannel | undefined> {
    const { channel } = await app.getUpdateStatus();
    return channel && (lastSwitch?.channel ?? channel);
}

const levelsOf = (profiles: Profiles) => Object.keys(profiles) as AutopilotLevel[];

/** What an agent may do without asking is decided on each device, so it is never sent to the account. */
export function withoutPermissions(profiles: Profiles): Profiles {
    const shared: Profiles = {};
    for (const level of levelsOf(profiles)) {
        const { permissions: _, ...rest } = profiles[level]!;
        shared[level] = rest;
    }
    return shared;
}

const PREFERENCES: { [K in Name]: DevicePreference<DevicePreferenceValues[K]> } = {
    delegation: {
        key: 'clowdy:devices-delegation',
        unset: {},
        read: (_root, session) => toJS(session.delegation),
        write: async (root, session, delegation) => {
            const taken = (await command(root, session, { type: 'settings.takePreferences', delegation })) as {
                delegation?: DelegationSettings;
            };
            session.setDelegation(taken.delegation ?? delegation);
        },
        isMerged: true,
    },
    autopilotProfiles: {
        key: 'clowdy:devices-autopilot-profiles',
        unset: {},
        read: (_root, session) => toJS(session.autopilotProfiles),
        write: async (root, session, autopilotProfiles) => {
            const taken = (await command(root, session, { type: 'settings.takePreferences', autopilotProfiles })) as {
                autopilotProfiles?: Profiles;
            };
            if (taken.autopilotProfiles) session.setAutopilotProfiles(taken.autopilotProfiles);
        },
        isMerged: true,
        share: withoutPermissions,
    },
    worktreeStart: {
        key: 'clowdy:devices-worktree-start',
        unset: 'checkout',
        read: (_root, session) => session.worktreeStart,
        write: async (root, session, value) => {
            await command(root, session, { type: 'settings.setWorktreeStart', value });
            session.setWorktreeStart(value);
        },
    },
    branchPrefix: {
        key: 'clowdy:devices-branch-prefix',
        unset: DEFAULT_BRANCH_PREFIX,
        // `branchPrefix` holds the one of this computer and delivers it to its daemon.
        read: (root, session) => (session === root.primarySession ? branchPrefix.value : undefined),
        write: async (root, session, prefix) => {
            if (session === root.primarySession) branchPrefix.setValue(prefix);
            else await command(root, session, { type: 'settings.setBranchPrefix', prefix });
        },
    },
    pullRequestAttribution: {
        key: 'clowdy:devices-pull-request-attribution',
        unset: true,
        read: (_root, session) => currentPullRequestAttribution(session.gatedTransport),
        write: (_root, session, enabled) => savePullRequestAttribution(session.gatedTransport, enabled),
    },
    gitAutoSync: {
        key: 'clowdy:devices-git-auto-sync',
        unset: true,
        read: async (_root, session) => {
            const autoSync = gitAutoSyncOf(session.gatedTransport, session);
            await autoSync.known();
            return autoSync.enabled;
        },
        write: (_root, session, enabled) => gitAutoSyncOf(session.gatedTransport, session).save(enabled),
    },
    gitSmartMode: {
        key: 'clowdy:devices-git-smart-mode',
        unset: true,
        read: async (_root, session) => {
            const smartMode = gitSmartModeOf(session.gatedTransport, session);
            await smartMode.known();
            return smartMode.unsupported ? undefined : smartMode.enabled;
        },
        write: async (_root, session, enabled) => {
            const smartMode = gitSmartModeOf(session.gatedTransport, session);
            await smartMode.known();
            if (smartMode.unsupported) return;
            await smartMode.saveEnabled(enabled);
        },
    },
    gitAutoUpdateInterval: {
        key: 'clowdy:devices-git-auto-update-interval',
        unset: DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
        read: async (_root, session) => {
            const smartMode = gitSmartModeOf(session.gatedTransport, session);
            await smartMode.known();
            return smartMode.unsupported ? undefined : smartMode.autoUpdateInterval;
        },
        write: async (_root, session, autoUpdateInterval) => {
            const smartMode = gitSmartModeOf(session.gatedTransport, session);
            await smartMode.known();
            if (smartMode.unsupported) return;
            await smartMode.saveAutoUpdateInterval(autoUpdateInterval);
        },
    },
    worktreeCleanupDelay: {
        key: 'clowdy:devices-worktree-cleanup-delay',
        unset: DEFAULT_WORKTREE_CLEANUP_DELAY,
        read: async (_root, session) => {
            const cleanup = worktreeCleanupOf(session.gatedTransport, session);
            await cleanup.known();
            return cleanup.unsupported ? undefined : cleanup.delay;
        },
        write: async (_root, session, delay) => {
            const cleanup = worktreeCleanupOf(session.gatedTransport, session);
            await cleanup.known();
            if (cleanup.unsupported) return;
            await cleanup.save(delay);
        },
    },
    archiveRetention: {
        key: 'clowdy:devices-archive-retention',
        unset: DEFAULT_ARCHIVE_RETENTION,
        read: async (_root, session) => {
            const { value, unreadable } = await session.gatedTransport.getArchiveRetention();
            return unreadable ? undefined : value;
        },
        write: (_root, session, value) => session.gatedTransport.setArchiveRetention(value),
    },
    chatWidgets: {
        key: 'clowdy:devices-chat-widgets',
        unset: true,
        read: async (_root, session) =>
            (await session.gatedTransport.getSkills()).entries.find(({ name }) => name === WIDGETS_SKILL)?.enabled,
        // A device with an older Clowdy has no such skill and refuses.
        write: (root, session, enabled) =>
            command(root, session, { type: 'skills.setEnabled', name: WIDGETS_SKILL, enabled }),
    },
    releaseChannel: {
        key: 'clowdy:devices-release-channel',
        unset: 'stable',
        read: async (root, session) => {
            const app = appOf(root, session);
            return app ? await channelOfApp(app) : (await session.gatedTransport.getServerReleaseChannel())?.channel;
        },
        write: async (root, session, channel) => {
            const app = appOf(root, session);
            if (!app) return session.gatedTransport.setServerReleaseChannel(channel);
            // A build that cannot change its channel has nothing to follow.
            if (!(await channelOfApp(app))) return;
            void switchAppChannel(app, channel).catch(() => undefined);
        },
    },
};
const NAMES = Object.keys(PREFERENCES) as Name[];
/** One type for a loop over the names: each value is only ever used with the preference of its own name. */
const preferenceOf = (name: Name) => PREFERENCES[name] as DevicePreference<unknown>;

/**
 * Preferences of the person that daemons act on, the same on all of their devices. A daemon keeps its copy, so its agents follow it with no app open. The account
 * keeps the choice (`accountPreferences.ts`), and an app of the person writes it to each of their devices it is connected to: at once when it changes, and to a
 * device that was away when it connects. Without an account, or with a backend older than this, each device keeps its own.
 */
export class DevicePreferences {
    values: { [K in Name]?: DevicePreferenceValues[K] } = {};
    /** Counts what devices took from the account: a view that asks its device by itself asks again. */
    delivered = 0;
    readonly #account: Pick<AccountPreferences, 'isSynced' | 'syncedAccount' | 'sync' | 'isHeld'>;
    /** What each device took since the app started: one that drops and comes back is not asked again, and one changed by hand is not fought with. */
    readonly #taken = new Map<string, Map<Name, unknown>>();
    readonly #working = new Set<DaemonSession>();
    /** The account this computer has given its choices to. */
    #offeredTo: string | undefined;
    #root: RootStore | undefined;

    constructor(
        account: Pick<AccountPreferences, 'isSynced' | 'syncedAccount' | 'sync' | 'isHeld'> = accountPreferences
    ) {
        this.#account = account;
        this.reload();
        makeAutoObservable(this);
    }

    reload(): void {
        const values: Record<string, unknown> = {};
        for (const name of NAMES) {
            const value = readStored(browserStorage(), preferenceOf(name).key);
            if (value !== undefined && value !== null) values[name] = value;
        }
        this.values = values as typeof this.values;
        // It also goes with a new worktree on a device that has none, so a window without a daemon keeps it too.
        const prefix = this.values.branchPrefix;
        if (typeof prefix === 'string' && prefix !== branchPrefix.value && !branchPrefixProblem(prefix))
            branchPrefix.setValue(prefix);
    }

    /** Whether a choice made on one device goes to the others. */
    get isShared(): boolean {
        return this.#account.isSynced;
    }

    start(root: RootStore): () => void {
        this.#root = root;
        const stop = reaction(
            () => ({
                account: this.#account.isSynced ? this.#account.syncedAccount : undefined,
                devices: root.ownSessions.map(({ daemonId }) => daemonId),
                values: toJS(this.values),
                held: NAMES.filter(name => this.#isHeld(name)),
            }),
            ({ account }) => {
                if (account !== undefined) this.#deliver();
            },
            { fireImmediately: true, equals: compareStructural }
        );
        return () => {
            stop();
            this.#root = undefined;
        };
    }

    /** Keeps the desktop app on the release channel of the account while its computer is no device that takes it (`RootStore.cloudOnly`). */
    followChannel(app: DesktopBridge): () => void {
        return reaction(
            () => (this.isShared && !this.#isHeld('releaseChannel') ? this.values.releaseChannel : undefined),
            channel => {
                if (!channel) return;
                void channelOfApp(app)
                    .then(current => (current && current !== channel ? switchAppChannel(app, channel) : undefined))
                    .catch(() => undefined);
            },
            { fireImmediately: true }
        );
    }

    /** Keeps a choice that a device has just taken, for the account and the person's other devices. */
    choose<K extends Name>(name: K, value: DevicePreferenceValues[K], session?: DaemonSession): void {
        const { share, key } = PREFERENCES[name];
        const plain = toJS(value);
        const choice = share ? share(plain) : plain;
        if (session) this.#took(session, name, choice);
        this.values = { ...this.values, [name]: choice };
        writeStored(browserStorage(), key, choice);
    }

    /**
     * Makes a choice that is asked for without a device. The account brings it to every device; without one, the connected devices take it here, and it throws when
     * none of them does.
     */
    async chooseForAll<K extends Name>(root: RootStore, name: K, value: DevicePreferenceValues[K]): Promise<void> {
        if (!this.isShared) {
            const sessions = root.ownSessions;
            const results = await Promise.allSettled(
                sessions.map(async session => {
                    await PREFERENCES[name].write(root, session, value);
                    this.#took(session, name, value);
                })
            );
            const failed = results.find(result => result.status === 'rejected');
            if (failed && results.every(result => result.status === 'rejected')) throw failed.reason;
        }
        this.choose(name, value);
    }

    /** A choice the account does not have stays where it was made, or an app that has the account's would undo it on the other devices. */
    #isHeld(name: Name): boolean {
        return this.#account.isHeld(preferenceOf(name).key.slice('clowdy:'.length));
    }

    #took(session: DaemonSession, name: Name, value: unknown): void {
        const taken = this.#taken.get(session.daemonId) ?? new Map<Name, unknown>();
        this.#taken.set(session.daemonId, taken.set(name, value));
    }

    #deliver(): void {
        for (const session of this.#root?.ownSessions ?? []) void this.#deliverTo(session);
        void this.#offer();
    }

    /** One device at a time takes one value at a time, always the latest. What it refuses waits for its next connection or the next choice. */
    async #deliverTo(session: DaemonSession): Promise<void> {
        const { daemonId } = session;
        if (this.#working.has(session)) return;
        this.#working.add(session);
        const refused = new Map<Name, unknown>();
        try {
            for (;;) {
                const root = this.#root;
                if (!root || !this.#account.isSynced || !root.ownSessions.includes(session)) return;
                const name = NAMES.find(name => {
                    const value = this.values[name];
                    const isDone = (done?: Map<Name, unknown>) => done?.has(name) && isSame(done.get(name), value);
                    return (
                        value !== undefined &&
                        !this.#isHeld(name) &&
                        !isDone(this.#taken.get(daemonId)) &&
                        !isDone(refused)
                    );
                });
                if (!name) return;

                const value = toJS(this.values[name]);
                const { read, write, isMerged } = preferenceOf(name);
                try {
                    const own = isMerged
                        ? undefined
                        : await Promise.resolve(read(root, session)).catch(() => undefined);
                    if (own === undefined || !isSame(own, value)) await write(root, session, value);
                    this.#took(session, name, value);
                    runInAction(() => {
                        this.delivered++;
                    });
                } catch {
                    refused.set(name, value);
                }
            }
        } finally {
            this.#working.delete(session);
        }
    }

    /** Gives the account what was chosen on this computer before the account kept it, where the account has no choice yet. */
    async #offer(): Promise<void> {
        const root = this.#root;
        const session = root?.primarySession;
        const account = this.#account.syncedAccount;
        if (!root || !session || !root.ownSessions.includes(session) || this.#offeredTo === account) return;
        this.#offeredTo = account;

        let isOffered = false;
        for (const name of NAMES) {
            if (this.values[name] !== undefined) continue;
            const { key, unset, read, share } = preferenceOf(name);
            const own = await Promise.resolve(read(root, session)).catch(() => undefined);
            // The person may have chosen, or changed accounts, while the device answered.
            if (this.#account.syncedAccount !== account) return;
            if (own === undefined || isSame(own, unset) || this.values[name] !== undefined) continue;
            const value = share ? share(own) : own;
            runInAction(() => offerPreference(key, value));
            isOffered = true;
        }
        if (isOffered) await this.#account.sync();
    }
}

export const devicePreferences = new DevicePreferences();
followPreferences(
    NAMES.map(name => PREFERENCES[name].key),
    () => devicePreferences.reload()
);
