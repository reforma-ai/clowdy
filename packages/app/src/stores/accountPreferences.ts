import { makeAutoObservable, reaction, runInAction } from 'mobx';

import { accountKey } from '../features/backends/backendCache';
import { BackendRequestError } from '../features/backends/backendsStore';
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
}

function readState(): AccountState {
    const stored = readStored(browserStorage(), STATE_KEY);
    const { account, waiting } = (stored && typeof stored === 'object' ? stored : {}) as Partial<AccountState>;
    return {
        ...(typeof account === 'string' && { account }),
        waiting: Array.isArray(waiting) ? waiting.filter(name => typeof name === 'string') : [],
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

/**
 * Keeps the followed preferences (`followedPreferences.ts`) the same on every device of the account. The latest choice of each wins. The first device gives the
 * account the choices it has, and the next ones take them. A choice the account could not be told of waits, also over a restart. An older backend answers 404:
 * every device then keeps its own.
 */
export class AccountPreferences {
    /** The account whose preferences this device has read since it started. */
    syncedAccount: string | undefined = undefined;
    #backends: Backends | undefined;
    #running: Promise<void> | undefined;
    #again = false;
    #timer: ReturnType<typeof setTimeout> | undefined;

    constructor() {
        makeAutoObservable(this);
    }

    /** The account in use is the one whose preferences are here. */
    get isSynced(): boolean {
        const home = this.syncedAccount !== undefined && this.#backends && personalHomeOf(this.#backends);
        return Boolean(home) && accountOf(home as BackendConnection) === this.syncedAccount;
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
                    const home = personalHomeOf(backends);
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
            try {
                do {
                    this.#again = false;
                    await this.#syncOnce();
                } while (this.#again);
            } catch {
                // Out of reach or refused: the window's next read tries again.
            } finally {
                this.#running = undefined;
            }
        };

        this.#running = run();

        return this.#running;
    }

    #chosen({ name }: FollowedPreference): void {
        const state = readState();
        // Without an account so far, the first sync offers every choice made here.
        if (!state.account) return;
        if (!state.waiting.includes(name)) writeState({ ...state, waiting: [...state.waiting, name] });

        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => void this.sync(), SEND_DELAY_MS);
    }

    async #syncOnce(): Promise<void> {
        const home = this.#backends && personalHomeOf(this.#backends);
        const account = home && accountOf(home);
        if (!home || !account) return;

        // What waits for another account is not this one's to have.
        if (readState().account !== account) writeState({ account, waiting: [] });

        const byName = new Map(followedPreferences().map(preference => [preference.name, preference]));
        const { waiting } = readState();
        const sent = this.#valuesOf(waiting, byName);
        const names = Object.keys(sent);
        // One whose choice is gone from this device has nothing to say.
        this.#settle(waiting.filter(name => byName.has(name) && !Object.hasOwn(sent, name)));
        let answer: BackendPreferences;
        try {
            answer = await this.#ask(home, names.length > 0 ? { values: sent } : undefined);
        } catch (error) {
            // The account will never take these, so they must not hold back the others.
            if (names.length > 0 && error instanceof BackendRequestError && error.status === 400) this.#settle(names);
            throw error;
        }
        if (!this.#isStill(account)) return;
        // One chosen again meanwhile still waits.
        this.#settle(names.filter(name => isSame(chosenPreference(byName.get(name)!), sent[name])));
        this.#take(answer, byName);

        const missing = this.#valuesOf(
            [...byName].flatMap(([name, preference]) =>
                Object.hasOwn(answer.values, name) || !preference.isOffered(chosenPreference(preference)) ? [] : name
            ),
            byName
        );
        if (Object.keys(missing).length > 0) {
            const filled = await this.#ask(home, { values: missing, onlyIfUnset: true });
            if (!this.#isStill(account)) return;
            this.#take(filled, byName);
        }
        runInAction(() => {
            this.syncedAccount = account;
        });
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
        const home = this.#backends && personalHomeOf(this.#backends);
        return home !== undefined && accountOf(home) === account && readState().account === account;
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

    #settle(names: readonly string[]): void {
        const state = readState();
        writeState({ ...state, waiting: state.waiting.filter(name => !names.includes(name)) });
    }

    #take({ values }: BackendPreferences, byName: ReadonlyMap<string, FollowedPreference>): void {
        const { waiting } = readState();
        runInAction(() => {
            for (const [name, value] of Object.entries(values)) {
                const preference = byName.get(name);
                if (!preference || waiting.includes(name) || isSame(chosenPreference(preference), value)) continue;
                takePreference(preference, value);
            }
        });
    }
}

const accountOf = ({ backendId, user }: BackendConnection): string | undefined =>
    backendId && user ? accountKey({ backendId, userId: user.id }) : undefined;

export const accountPreferences = new AccountPreferences();
