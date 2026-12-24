import { cachedGitRead, gitLine } from '../domain/git';
import { TtlCache } from '../lib/cache';
import { Slots } from '../lib/slots';
import { asObject } from './pullRequestRollup';
import { commitAt, mergeBaseOf } from './status';

import type { GitHubRepo, GitPullRequestInfo } from '@clowdy/protocol';
import type { Place } from '../domain/places';

type Protection = 'protected' | 'unprotected' | 'missing';
export interface ForgeBranch {
    protection?: Protection;
    commit?: string;
}
type ReadForgeBranch = (branch: string, fresh?: boolean) => Promise<ForgeBranch | undefined>;
type RepositoryInfo = Extract<GitPullRequestInfo, { isRepository: true }>;

export const PROTECTION_TIMEOUT_MS = 5000;

/** A branch-specific 404 is evidence it is absent. Generic 404s can hide a permission problem. */
export function forgeBranchOf(branch: string, status: number | undefined, body: unknown): ForgeBranch | undefined {
    const result = asObject(body);
    if (status === 404 && typeof result?.message === 'string' && /^(?:404 )?branch not found$/i.test(result.message))
        return { protection: 'missing' };
    if (status !== 200 || result?.name !== branch) return undefined;
    const tip = asObject(result.commit);
    const commit = tip?.sha ?? tip?.id;
    return {
        ...(typeof result.protected === 'boolean' && { protection: result.protected ? 'protected' : 'unprotected' }),
        ...(typeof commit === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) && { commit }),
    };
}

/** The same branch's protection is shared across all checkouts of its repository. */
export class ForgeBranchReads {
    readonly #answers: TtlCache<ForgeBranch | undefined>;
    readonly #slots = new Slots(4);

    constructor(now: () => number, limit: number) {
        this.#answers = new TtlCache({ now, limit });
    }

    clear(): void {
        this.#answers.clear();
    }

    read(repo: GitHubRepo, branch: string, load: ReadForgeBranch, fresh = false): Promise<ForgeBranch | undefined> {
        const request = () => this.#slots.run(() => load(branch)).catch(() => undefined);
        if (fresh) return request();
        const key = JSON.stringify([repo.host, repo.owner, repo.name, branch]);
        return cachedGitRead(this.#answers, key, async () => {
            const value = await request();
            return { value, keepMs: value === undefined ? 5000 : 30_000 };
        });
    }
}

/** Add the exact comparison target to the HTTP read. Other PR consumers only need the request itself. */
export async function withBranchInfo(
    info: GitPullRequestInfo,
    place: Place,
    head: string | undefined,
    include: boolean,
    read?: ReadForgeBranch,
    destination?: string,
    destinationFresh = false
): Promise<GitPullRequestInfo> {
    if (!info.isRepository) return info;
    const { defaultBranch: knownDefault, ...request } = info;
    if (!include) return request;
    const defaultBranch =
        knownDefault ??
        (await gitLine(place.path, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']))?.replace(
            /^refs\/remotes\/origin\//,
            ''
        );
    const selected = destination === undefined ? undefined : await read?.(destination, destinationFresh);
    const localTip =
        destination !== undefined && selected?.commit
            ? await commitAt(place.path, `refs/heads/${destination}`).catch(() => undefined)
            : undefined;
    const requestDestination =
        destination === undefined
            ? undefined
            : {
                  name: destination,
                  ...(localTip && localTip === selected?.commit && { commit: localTip }),
                  ...(selected?.protection && selected.protection !== 'missing' && { protection: selected.protection }),
              };
    const answer: RepositoryInfo = {
        ...info,
        ...(defaultBranch && { defaultBranch }),
        ...(requestDestination && { requestDestination }),
    };
    if (
        destination !== undefined ||
        !read ||
        head === undefined ||
        info.pullRequest?.state === 'open' ||
        info.pullRequest?.state === 'draft'
    )
        return answer;

    // The current PR's base is the same hint status uses, and an explicit workspace comparison takes priority there too.
    const base = await mergeBaseOf(place, { base: info.pullRequest?.base }).catch(() => undefined);
    if (base?.state !== 'ready' || base.mergeBase === base.head || base.mergeBase !== base.commit) return answer;
    const ref = base.ref;
    if (!ref) return answer;
    const localPrefix = 'refs/heads/';
    const originPrefix = 'refs/remotes/origin/';
    const onOrigin = ref.startsWith(originPrefix);
    const name = onOrigin
        ? ref.slice(originPrefix.length)
        : ref.startsWith(localPrefix)
          ? ref.slice(localPrefix.length)
          : '';
    // A local branch named origin/<name> has the same display name as origin's <name>.
    if (!name || base.name.replace(/^origin\//, '') !== name || name === head || name === 'HEAD') return answer;
    if (/^[0-9a-f]{7,40}$/i.test(name)) return answer;
    const [localRef, originRef] = await Promise.all([
        commitAt(place.path, localPrefix + name),
        commitAt(place.path, originPrefix + name),
    ]).catch(() => [undefined, undefined]);
    if ((onOrigin ? originRef : localRef) !== base.commit) return answer;

    const local = localRef !== undefined;
    const remote = (await read(name))?.protection;
    const protection = remote === 'missing' ? (local && originRef === undefined ? 'local' : undefined) : remote;
    return { ...answer, comparisonBranch: { name, local, ...(protection && { protection }) } };
}
