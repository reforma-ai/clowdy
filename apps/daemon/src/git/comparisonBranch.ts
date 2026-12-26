import { cachedGitReadSwr, gitLine } from '../domain/git';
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
export interface ForgeBranchLoadResult {
    value: ForgeBranch | undefined;
    etag?: string;
    notModified?: boolean;
}
type ReadForgeBranch = (
    branch: string,
    fresh?: boolean,
    etag?: string
) => Promise<ForgeBranch | ForgeBranchLoadResult | undefined>;
type RepositoryInfo = Extract<GitPullRequestInfo, { isRepository: true }>;

export const PROTECTION_TIMEOUT_MS = 5000;
const FORGE_BRANCH_STALE_MS = 10 * 60_000;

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

function isLoadResult(raw: ForgeBranch | ForgeBranchLoadResult | undefined): raw is ForgeBranchLoadResult {
    return raw !== undefined && ('value' in raw || 'notModified' in raw || 'etag' in raw);
}

/** The same branch's protection is shared across all checkouts of its repository, with SWR and conditional ETag support. */
export class ForgeBranchReads {
    readonly #answers: TtlCache<ForgeBranch | undefined>;
    readonly #etags = new Map<string, string>();
    readonly #limit: number;
    readonly #slots = new Slots(4);

    constructor(now: () => number, limit: number) {
        this.#answers = new TtlCache({ now, limit });
        this.#limit = limit;
    }

    clear(): void {
        this.#answers.clear();
        this.#etags.clear();
    }

    #rememberEtag(key: string, etag: string): void {
        this.#etags.delete(key);
        while (this.#etags.size >= this.#limit) {
            const oldest = this.#etags.keys().next().value;
            if (oldest === undefined) break;
            this.#etags.delete(oldest);
        }
        this.#etags.set(key, etag);
    }

    read(repo: GitHubRepo, branch: string, load: ReadForgeBranch, fresh = false): Promise<ForgeBranch | undefined> {
        const key = JSON.stringify([repo.host, repo.owner, repo.name, branch]);
        const fetchOnce = async (useEtag: boolean): Promise<ForgeBranch | undefined> => {
            // Only send If-None-Match when we actually hold a cached value to return on 304.
            const cached = useEtag ? this.#answers.peekStale(key) : undefined;
            const previousEtag = cached !== undefined ? this.#etags.get(key) : undefined;
            if (useEtag && cached === undefined) this.#etags.delete(key);

            const raw = await this.#slots.run(() => load(branch, fresh, previousEtag)).catch(() => undefined);
            if (isLoadResult(raw)) {
                if (raw.notModified) {
                    const current = this.#answers.peekStale(key) ?? cached;
                    if (current !== undefined) return current;
                    // Value was evicted while the conditional request was in flight: drop ETag and ask once unconditionally.
                    this.#etags.delete(key);
                    return previousEtag !== undefined ? fetchOnce(false) : undefined;
                }
                if (raw.etag && raw.value !== undefined) {
                    this.#rememberEtag(key, raw.etag);
                } else if (!raw.etag) {
                    this.#etags.delete(key);
                }
                return raw.value;
            }
            return raw;
        };

        if (fresh) {
            return fetchOnce(false).then(value => {
                if (value !== undefined) this.#answers.set(key, value, 30_000, FORGE_BRANCH_STALE_MS);
                return value;
            });
        }

        return cachedGitReadSwr(
            this.#answers,
            key,
            async () => {
                const value = await fetchOnce(true);
                return {
                    value,
                    keepMs: value === undefined ? 5000 : 30_000,
                    staleMs: value === undefined ? 0 : FORGE_BRANCH_STALE_MS,
                };
            },
            { staleMs: FORGE_BRANCH_STALE_MS, retryDelayMs: 10_000 }
        );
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
    const resolvedSelected = isLoadResult(selected) ? selected.value : selected;
    const localTip =
        destination !== undefined && resolvedSelected?.commit
            ? await commitAt(place.path, `refs/heads/${destination}`).catch(() => undefined)
            : undefined;
    const requestDestination =
        destination === undefined
            ? undefined
            : {
                  name: destination,
                  ...(localTip && localTip === resolvedSelected?.commit && { commit: localTip }),
                  ...(resolvedSelected?.protection &&
                      resolvedSelected.protection !== 'missing' && { protection: resolvedSelected.protection }),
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
    const rawRemote = await read(name);
    const remote = (isLoadResult(rawRemote) ? rawRemote.value : rawRemote)?.protection;
    const protection = remote === 'missing' ? (local && originRef === undefined ? 'local' : undefined) : remote;
    return { ...answer, comparisonBranch: { name, local, ...(protection && { protection }) } };
}
