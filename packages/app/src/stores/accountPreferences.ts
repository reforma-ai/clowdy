import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, reaction, runInAction } from 'mobx';

import { accountKey } from '../features/backends/backendCache';
import { BackendRequestError } from '../features/backends/backendsStore';
import { isConnected } from '../features/backends/backendsView';
import { personalHomeOf } from '../features/memory/memoryDelivery';
import {
    chosenPreference,
    type FollowedPreference,
    followedPreferences,
    followOtherWindows,
    onPreferenceChosen,
    takePreference,
} from './followedPreferences';
import { browserStorage, readStored, writeStored } from './storage';

import type { BackendPreferences, BackendPreferencesChange } from '@clowdy/protocol';
import type { BackendConnection } from '../bridge/backends';
import type { Backends } from '../features/backends/backendsStore';

const STATE_KEY = 'clowdy:account-preferences';
/** A choice waits this long for the next one, so a dragged list is sent once. */
const SEND_DELAY_MS = 400;
/** How often a window on show asks for the changes of other devices, besides when it gets the focus. */
const READ_INTERVAL_MS = 60_000;

/** What this device knows of its account, shared by the windows of the app. */
interface AccountState {
    /** The account whose preferences are here, kept after a sign-out: what is chosen meanwhile goes to it at the next sign-in. */
    account?: string;
    /** Names chosen here that the account does not have yet. */
    waiting: string[];
    /** Names chosen here that the account refused. The choice stays on this device, and the next one of that name is sent again. */
    refused: string[];
    /** The latest state of the account that was taken here. */
    revision?: number;
}

function readState(): AccountState {
    const stored = readStored(browserStorage(), STATE_KEY);
    const { account, waiting, refused, revision } = (
        stored && typeof stored === 'object' ? stored : {}
    ) as Partial<AccountState>;
    const names = (value: unknown) => (Array.isArray(value) ? value.filter(name => typeof name === 'string') : []);
    return {
        ...(typeof account === 'string' && { account }),
        waiting: names(waiting),
        refused: names(refused),
        ...(typeof revision === 'number' && { revision }),
    };
}

const writeState = (state: AccountState) => writeStored(browserStorage(), STATE_KEY, state);
export const isSame = (a: unknown, b: unknown) => a === b || JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** The value with the keys of its objects in one order: a database may answer them in another. */
function sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sorted);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, item]) => [key, sorted(item)])
    );
}

/** The account will never take what it was sent: it is not a preference it knows how to keep, or there is no room for it. */
const isRefusal = (error: unknown) =>
    error instanceof BackendRequestError && (error.status === 400 || error.status === 413);

/**
 * Keeps the followed preferences (`followedPreferences.ts`) the same on every device of the account. The latest choice of each wins. The first device gives the
 * account the choices it has, and the next ones take them. A choice the account could not be told of waits, also over a restart. An older backend answers 404:
 * every device then keeps its own.
 *
 * A person can be signed in to several backends. The account stays the one the preferences are of until they sign out of it: while it is away nothing is taken from
 * another, whose older values would replace them on every device.
 */
export class AccountPreferences {
    /** The account whose preferences this device has read since it started. */
    syncedAccount: string | undefined = undefined;
    #backends: Backends | undefined;
    #running: Promise<void> | undefined;
    #again = false;
    /** Counts the changes of what waits, which is in storage for all windows to see. */
    stateChanges = 0;
    /** Names chosen since the last request to an account that was not asked before. */
    readonly #chosenMeanwhile = new Set<string>();
    #timer: ReturnType<typeof setTimeout> | undefined;

    constructor() {
        makeAutoObservable(this);
    }

    /** The account in use is the one whose preferences are here. */
    get isSynced(): boolean {
        const home = this.syncedAccount === undefined ? undefined : this.#home();
        return home !== undefined && accountOf(home) === this.syncedAccount;
    }

    start(backends: Backends): () => void {
        this.#backends = backends;
        const read = () => {
            if (document.visibilityState === 'visible') void this.sync();
        };
        const interval = setInterval(read, READ_INTERVAL_MS);
        window.addEventListener('focus', read);
        document.addEventListener('visibilitychange', read);
        const stops = [
            followOtherWindows(),
            onPreferenceChosen(preference => this.#chosen(preference)),
            reaction(
                () => {
                    const home = this.#home();
                    return home && accountOf(home);
                },
                account => {
                    if (account) void this.sync();
                },
                { fireImmediately: true }
            ),
        ];

        return () => {
            for (const stop of stops) stop();
            clearInterval(interval);
            clearTimeout(this.#timer);
            window.removeEventListener('focus', read);
            document.removeEventListener('visibilitychange', read);
            this.#backends = undefined;
            this.syncedAccount = undefined;
        };
    }

    /** Sends what waits and takes what changed, once at a time. A failure leaves both for the next time. */
    sync(): Promise<void> {
        if (this.#running) {
            this.#again = true;
            return this.#running;
        }

        const run = async () => {
            do {
                this.#again = false;
                try {
                    await this.#syncOnce();
                } catch {
                    // Out of reach: the window's next read tries again.
                }
            } while (this.#again);
            this.#running = undefined;
        };

        this.#running = run();

        return this.#running;
    }

    /** The account does not have the choice made here, so far or for good. */
    isHeld(name: string): boolean {
        void this.stateChanges;
        const { waiting, refused } = readState();
        return waiting.includes(name) || refused.includes(name);
    }

    #write(state: AccountState): void {
        writeState(state);
        runInAction(() => {
            this.stateChanges++;
        });
    }

    /** The connection to the account of the preferences, while it answers. */
    #home(): BackendConnection | undefined {
        const backends = this.#backends;
        // One that is starting may be the account's: which it is shows in a moment.
        if (!backends?.loaded || backends.connections.some(({ status }) => status === 'starting')) return undefined;
        const { account } = readState();
        if (account !== undefined) {
            const kept = backends.connections.find(connection => accountOf(connection) === account);
            if (kept && isConnected(kept)) return kept;
            // Only a sign-out ends it. One that is away, or whose sign-in ran out, comes back with the person's choices.
            const isAwaited = ({ status }: BackendConnection) => status === 'unreachable' || status === 'unauthorized';
            if (
                kept
                    ? kept.status !== 'signedOut'
                    : backends.connections.some(each => !accountOf(each) && isAwaited(each))
            )
                return undefined;
        }
        return personalHomeOf(backends);
    }

    #chosen({ name }: FollowedPreference): void {
        this.#chosenMeanwhile.add(name);
        const state = readState();
        // Without an account so far, the first sync offers every choice made here.
        if (!state.account) return;
        this.#write({
            ...state,
            waiting: [...new Set([...state.waiting, name])],
            refused: state.refused.filter(each => each !== name),
        });

        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.sync(), SEND_DELAY_MS);
    }

    async #syncOnce(): Promise<void> {
        const home = this.#home();
        const account = home && accountOf(home);
        if (!home || !account) return;

        const byName = new Map(followedPreferences().map(preference => [preference.name, preference]));
        const before = readState();
        // What waits for another account is not this one's to have.
        const isKnown = before.account === account;
        const sent = isKnown ? this.#valuesOf(before.waiting, byName) : {};
        this.#chosenMeanwhile.clear();
        const { answer, refused } = await this.#send(home, sent);
        if (!this.#isStill(account)) return;

        const state = readState();
        if (state.account !== account) {
            // Kept only now: a backend that cannot keep preferences must still get them as the first ones once it can.
            this.#write({ account, waiting: [...this.#chosenMeanwhile], refused: [], revision: answer.revision });
            if (this.#chosenMeanwhile.size > 0) this.#again = true;
        } else if (state.revision !== before.revision && answer.revision < (state.revision ?? 0)) {
            // Another window took a newer state while this answer was on its way.
            this.#again = true;
            return;
        } else {
            const isSettled = (name: string) =>
                Object.hasOwn(sent, name)
                    ? isSame(chosenPreference(byName.get(name)!), sent[name]) // One chosen again meanwhile still waits.
                    : byName.has(name) && chosenPreference(byName.get(name)!) === undefined;
            this.#write({
                account,
                waiting: state.waiting.filter(name => !isSettled(name)),
                refused: [...new Set([...state.refused, ...refused.filter(isSettled)])],
                revision: answer.revision,
            });
        }
        this.#take(answer, byName);

        const missing = this.#valuesOf(
            [...byName].flatMap(([name, preference]) =>
                Object.hasOwn(answer.values, name) ||
                readState().refused.includes(name) ||
                !preference.isOffered(chosenPreference(preference))
                    ? []
                    : name
            ),
            byName
        );
        let isRefused = refused.length > 0;
        if (Object.keys(missing).length > 0) {
            const filled = await this.#send(home, missing, true);
            if (!this.#isStill(account)) return;
            if (filled.refused.length > 0) {
                const kept = readState();
                this.#write({ ...kept, refused: [...new Set([...kept.refused, ...filled.refused])] });
                isRefused = true;
            }
            const kept = readState();
            if (filled.answer.revision < (kept.revision ?? 0)) this.#again = true;
            else {
                this.#write({ ...kept, revision: filled.answer.revision });
                this.#take(filled.answer, byName);
            }
        }
        if (isRefused) toast.warning({ message: m.desktop_settings_preference_not_synced() });
        runInAction(() => {
            this.syncedAccount = account;
        });
    }

    /** Asks for the preferences, giving `values` first. When they are refused together, each is sent alone, so one does not hold back the others. */
    async #send(
        home: BackendConnection,
        values: Record<string, unknown>,
        onlyIfUnset = false
    ): Promise<{ answer: BackendPreferences; refused: string[] }> {
        const names = Object.keys(values);
        if (names.length === 0) return { answer: await this.#ask(home), refused: [] };
        try {
            const answer = await this.#ask(home, { values, ...(onlyIfUnset && { onlyIfUnset }) });
            return { answer, refused: [] };
        } catch (error) {
            if (!isRefusal(error)) throw error;
        }
        if (names.length === 1) return { answer: await this.#ask(home), refused: names };

        const refused: string[] = [];
        let answer: BackendPreferences | undefined;
        for (const name of names) {
            const one = await this.#send(home, { [name]: values[name] }, onlyIfUnset);
            answer = one.answer;
            refused.push(...one.refused);
        }
        return { answer: answer!, refused };
    }

    #ask(home: BackendConnection, change?: BackendPreferencesChange): Promise<BackendPreferences> {
        return this.#backends!.request<BackendPreferences>(
            home.id,
            change ? 'PATCH' : 'GET',
            '/v1/preferences',
            change
        );
    }

    /** The person may have signed out or in to another account while the backend answered. */
    #isStill(account: string): boolean {
        const home = this.#home();
        return home !== undefined && accountOf(home) === account;
    }

    #valuesOf(names: readonly string[], byName: ReadonlyMap<string, FollowedPreference>): Record<string, unknown> {
        const values: Record<string, unknown> = {};
        for (const name of names) {
            const preference = byName.get(name);
            const value = preference && chosenPreference(preference);
            if (value !== undefined) values[name] = value;
        }
        return values;
    }

    #take({ values }: BackendPreferences, byName: ReadonlyMap<string, FollowedPreference>): void {
        const { waiting, refused } = readState();
        const own = new Set([...waiting, ...refused]);
        runInAction(() => {
            for (const [name, value] of Object.entries(values)) {
                const preference = byName.get(name);
                if (!preference || own.has(name) || isSame(chosenPreference(preference), value)) continue;
                takePreference(preference, value);
            }
        });
    }
}

const accountOf = ({ backendId, user }: BackendConnection): string | undefined =>
    backendId && user ? accountKey({ backendId, userId: user.id }) : undefined;

export const accountPreferences = new AccountPreferences();
