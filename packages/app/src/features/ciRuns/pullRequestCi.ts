import { parsePullRequestUrl } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';

import type { CiRun, GitChecks, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const MAX_KEPT = 100;

/**
 * What one device said last of the CI of pull requests, by address, for everything that shows it: the row of the branch, a row linked to the chat, the line of the rail and the popover.
 * The device tells of each change (`pullRequest.ci.changed`), and a row is also read on its own, so what is newer is judged by one sequence: an event wins over a read that began before it.
 */
export class PullRequestCiStore {
    readonly #live = observable.map<string, { checks: GitChecks; seq: number }>(undefined, { deep: false });
    readonly #runs = observable.map<string, { run: CiRun; revision: number }>(undefined, { deep: false });
    #seq = 0;

    /** Takes a place in the sequence. A read takes one when it begins. */
    next = (): number => ++this.#seq;

    /** The device says that the CI of a pull request changed. */
    note(url: string, checks: GitChecks): void {
        runInAction(() => keep(this.#live, pullRequestKey(url), { checks, seq: this.next() }));
    }

    /** The newest counts: those of a read that began at `seq`, or what the device said since. */
    latest<T extends GitChecks | undefined>(url: string, checks: T, seq: number): T | GitChecks {
        const live = this.#live.get(pullRequestKey(url));

        // A read that does not know them takes nothing away.
        return live && (live.seq > seq || checks === undefined) ? live.checks : checks;
    }

    /** Changes with every change that the device tells of. */
    revisionOf(url: string): number {
        return this.#live.get(pullRequestKey(url))?.seq ?? 0;
    }

    /** The CI as it was last read. A collapsed card can require a read since the last change. */
    runOf(url: string, currentOnly = false): CiRun | undefined {
        const snapshot = this.#runs.get(pullRequestKey(url));

        return snapshot && (!currentOnly || snapshot.revision === this.revisionOf(url)) ? snapshot.run : undefined;
    }

    remember(url: string, run: CiRun, revision: number): void {
        runInAction(() => keep(this.#runs, pullRequestKey(url), { run, revision }));
    }
}

/** One address for a pull request, however it was written. */
export const pullRequestKey = (url: string): string => (parsePullRequestUrl(url)?.url ?? url).toLowerCase();

/** Sets it as the newest one and lets the oldest go. */
function keep<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key);
    map.set(key, value);

    if (map.size > MAX_KEPT) map.delete(map.keys().next().value!);
}

const stores = new WeakMap<object, PullRequestCiStore>();

export function pullRequestCiOf(transport: object): PullRequestCiStore {
    let store = stores.get(transport);

    if (!store) {
        store = new PullRequestCiStore();
        stores.set(transport, store);
    }

    return store;
}

/** Reads the CI of a pull request with its jobs. Fails when the device cannot say. */
export async function readPullRequestCi(
    transport: Pick<Transport, 'getPullRequestCi'>,
    projectId: ProjectId,
    url: string
): Promise<CiRun> {
    const { ci } = await transport.getPullRequestCi(projectId, url);

    if (!ci) throw new Error('No CI is known for this pull request');

    return ci;
}
