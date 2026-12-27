import { CHECK_TIMEOUT_MS, runCheck } from './updater';

import type { AgentInfo, AgentRelease } from '@clowdy/protocol';
import type { Provider, UpdateCheck } from './types';
import type { UpdaterTarget } from './updater';

const FRESH_MS = 60 * 60_000;
const RETRY_MS = 60_000;
const RELEASE_TIMEOUT_MS = 10_000;

/** Only stable three-part versions can be compared without knowing a provider's channel policy. */
function stableVersion(value: string): number[] | undefined {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return undefined;
    const parts = value.split('.').map(Number);
    return parts.every(Number.isSafeInteger) ? parts : undefined;
}

interface Entry {
    key: string;
    state: AgentRelease;
    expires: number;
    pending: boolean;
    controller: AbortController;
}

/** The program and the environment a CLI's own check runs in (`Maintenance.updaterTarget`); `undefined` where the copy is not one Clowdy asks. */
export type ProbeTarget = (id: string) => Promise<UpdaterTarget | undefined>;

/** Release lookups belong to provider declarations and never mutate an installation. */
export class ReleaseChecks {
    private entries = new Map<string, Entry>();
    private stopped = false;
    private abort = new AbortController();

    constructor(
        private providers: ReadonlyMap<string, Provider>,
        private announce: () => void,
        private fetcher: typeof fetch = fetch,
        private now: () => number = Date.now,
        private probe?: ProbeTarget
    ) {}

    decorate(info: AgentInfo): AgentInfo {
        const provider = this.providers.get(info.id);
        // A copy the person installed is asked its own CLI when that has a check: it knows its channel, which the vendor's release list does not.
        const own =
            provider?.updater?.check && info.canUpdate && info.updateCommand && this.probe ? provider : undefined;
        const check = provider?.latestRelease;
        // A release list that only describes Clowdy's own copies (Pi's) says nothing of the person's: for them `canUpdate` comes with `updateCommand`.
        const foreign = !info.canUpdate || !!info.updateCommand;
        if ((!check && !own) || !info.path || (provider?.managedNpm?.releaseOwnedOnly && foreign && !own)) {
            this.entries.get(info.id)?.controller.abort();
            this.entries.delete(info.id);
            return info;
        }
        const key = `${info.path}\0${info.version ?? ''}`;
        let entry = this.entries.get(info.id);
        if (!entry || entry.key !== key || (!entry.pending && this.now() >= entry.expires)) {
            entry?.controller.abort();
            entry = { key, state: { state: 'checking' }, expires: 0, pending: true, controller: new AbortController() };
            this.entries.set(info.id, entry);
            void this.read(
                info,
                entry,
                own ? signal => this.askCli(own, info.id, signal) : signal => this.askRelease(check!, info, signal),
                own ? CHECK_TIMEOUT_MS : RELEASE_TIMEOUT_MS
            );
        }
        const updateGuide = this.providers.get(info.id)?.updateGuide;
        return { ...info, release: entry.state, ...(updateGuide && { updateGuide }) };
    }

    refresh(): void {
        const previous = [...this.entries.values()];
        this.entries.clear();
        for (const entry of previous) entry.controller.abort();
    }

    stop(): void {
        this.stopped = true;
        this.abort.abort();
    }

    /** The vendor's release list against the installed version, which has to be a stable one for the two to be compared. */
    private async askRelease(
        check: NonNullable<Provider['latestRelease']>,
        info: AgentInfo,
        signal: AbortSignal
    ): Promise<UpdateCheck> {
        const installed = info.version && stableVersion(info.version);
        if (!installed) throw new Error('Installed version or release channel is unknown');
        const version = await check(this.fetcher, signal, info.version);
        const latest = stableVersion(version);
        if (!latest) throw new Error('The available version is not a stable release');
        let order = 0;
        for (let i = 0; i < 3 && order === 0; i++) order = installed[i]! - latest[i]!;
        return { latestVersion: version, updateAvailable: order < 0 };
    }

    /** The CLI's own check, run in the environment of a probe. */
    private async askCli(provider: Provider, id: string, signal: AbortSignal): Promise<UpdateCheck> {
        const target = await this.probe?.(id);
        if (!target) throw new Error('The client cannot be run');
        return runCheck(provider, target, signal);
    }

    private async read(
        info: AgentInfo,
        entry: Entry,
        lookup: (signal: AbortSignal) => Promise<UpdateCheck>,
        timeoutMs: number
    ): Promise<void> {
        let state: AgentRelease;
        try {
            const found = await lookup(
                AbortSignal.any([this.abort.signal, entry.controller.signal, AbortSignal.timeout(timeoutMs)])
            );
            state = { state: found.updateAvailable ? 'available' : 'current', latestVersion: found.latestVersion };
        } catch {
            state = { state: 'unknown' };
        }
        if (this.stopped || this.entries.get(info.id) !== entry) return;
        entry.state = state;
        entry.pending = false;
        entry.expires = this.now() + (state.state === 'unknown' ? RETRY_MS : FRESH_MS);
        this.announce();
    }
}
