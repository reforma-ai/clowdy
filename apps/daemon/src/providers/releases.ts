import type { AgentInfo, AgentRelease } from '@clowdy/protocol';
import type { Provider } from './types';

const FRESH_MS = 60 * 60_000;
const RETRY_MS = 60_000;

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

/** Release lookups belong to provider declarations and never mutate an installation. */
export class ReleaseChecks {
    private entries = new Map<string, Entry>();
    private stopped = false;
    private abort = new AbortController();

    constructor(
        private providers: ReadonlyMap<string, Provider>,
        private announce: () => void,
        private fetcher: typeof fetch = fetch,
        private now: () => number = Date.now
    ) {}

    decorate(info: AgentInfo): AgentInfo {
        const provider = this.providers.get(info.id);
        const check = provider?.latestRelease;
        if (!check || !info.path || (provider?.managedNpm?.releaseOwnedOnly && !info.canUpdate)) {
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
            void this.read(info, entry, check);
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

    private async read(info: AgentInfo, entry: Entry, check: NonNullable<Provider['latestRelease']>): Promise<void> {
        let state: AgentRelease;
        try {
            const installed = info.version && stableVersion(info.version);
            if (!installed) throw new Error('Installed version or release channel is unknown');
            const version = await check(
                this.fetcher,
                AbortSignal.any([this.abort.signal, entry.controller.signal, AbortSignal.timeout(10_000)]),
                info.version
            );
            const latest = stableVersion(version);
            if (!latest) throw new Error('The available version is not a stable release');
            let order = 0;
            for (let i = 0; i < 3 && order === 0; i++) order = installed[i]! - latest[i]!;
            state = { state: order < 0 ? 'available' : 'current', latestVersion: version };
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
