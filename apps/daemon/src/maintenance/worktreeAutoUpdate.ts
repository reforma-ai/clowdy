import { getWorkspaceOwner } from '../actor';
import { readGitAutoSync, readGitAutoUpdateInterval, readGitSmartMode } from '../db/appSettings';
import { placeHasLocalOnlyAutomation } from '../db/automationRuns';
import { getChat } from '../db/chats';
import { listProjects } from '../db/projects';
import { chatsOfWorkspace, listWorkspacesOfProject } from '../db/workspaces';
import { gitAnswer, gitLine, gitRead } from '../domain/git';
import { anyChatsWorkingIn } from '../domain/places';
import {
    assertWorkspaceAvailable,
    exclusive,
    pathKey,
    samePlace,
    workspacePreparationInProgress,
} from '../domain/workspaces';
import { tryFastForwardLocalBranch } from '../git/advanceBranch';
import { prepareSshEnv } from '../git/cloneEngine';
import { writeLine } from '../git/commit';
import { isGitHubComRemote, parseRemote, sameGitRepository } from '../git/githubRemote';
import { rememberFetch } from '../git/lastFetch';
import { protectIgnoredFiles } from '../git/mergeFiles';
import { runGitWrite } from '../git/remote';
import {
    baseOf,
    checkoutOf,
    countChanges,
    defaultBranchOf,
    forgetTreeReads,
    placeOf,
    workingTreeRoot,
} from '../git/state';
import { commitAt, mergeBaseOf } from '../git/status';
import { operationUnderWay, switchRepositoryKey } from '../git/switch';
import { LEFTOVER_GRACE_MS, runProgram } from '../process/run';

import type {
    Chat,
    FolderId,
    GitAutoUpdateInterval,
    Project,
    ProjectFolder,
    ProjectId,
    WorkspaceId,
} from '@clowdy/protocol';
import type { Services } from '../commands/context';
import type { Place } from '../domain/places';
import type { WriteEnvironment } from '../git/writeEnv';

const ORIGIN = 'origin';
const HEADS = 'refs/heads/';
const REMOTE_HEADS = `refs/remotes/${ORIGIN}/`;
const REF_RACE = /cannot lock ref|incorrect old value/i;

const DEFAULT_FIRST_DELAY_MS = 60_000;
const FETCH_TIMEOUT_MS = 60_000;
const CHECK_TIMEOUT_MS = 30_000;
const MERGE_TIMEOUT_MS = 120_000;
const ABORT_TIMEOUT_MS = 30_000;
const MAX_PRINTED_CHARS = 64 * 1024;

const INTERVAL_MS: Record<Exclude<GitAutoUpdateInterval, 'off'>, number> = {
    '15m': 15 * 60_000,
    '30m': 30 * 60_000,
    '1h': 60 * 60_000,
    '4h': 4 * 60 * 60_000,
    '24h': 24 * 60 * 60_000,
};

export function intervalMsFor(interval: GitAutoUpdateInterval): number | undefined {
    return interval === 'off' ? undefined : INTERVAL_MS[interval];
}

export interface WorktreeAutoUpdateOptions {
    firstDelayMs?: number;
    intervalMs?: number;
    environment?: WriteEnvironment;
}

interface Checkout {
    place: Place;
    branch: string;
    commit: string;
}

interface MergeTarget {
    commit: string;
    ref?: string;
    name: string;
}

function stripOrigin(branch: string): string {
    return branch.replace(/^(?:refs\/remotes\/)?origin\//, '');
}

function nonEmptyLines(result: { ok: true; stdout: string } | { ok: false }): string[] {
    if (!result.ok) return [];
    return result.stdout
        .replace(/\r?\n$/, '')
        .split(/\r?\n/)
        .filter(Boolean);
}

/** Whether a push URL targets the same repository as `origin`'s fetch URL (including HTTPS fetch + SSH push). */
export function sameOriginEndpoint(fetchUrl: string, pushUrl: string): boolean {
    if (fetchUrl === pushUrl) return true;
    if (/^git:\/\//i.test(pushUrl)) return false;
    if (/^http:\/\//i.test(pushUrl) && !/^http:\/\//i.test(fetchUrl)) return false;
    const fetchRepo = parseRemote(fetchUrl);
    const pushRepo = parseRemote(pushUrl);
    if (!fetchRepo || !pushRepo) return false;
    if (fetchRepo.host === 'github.com' || pushRepo.host === 'github.com') {
        return (
            isGitHubComRemote(fetchUrl) &&
            isGitHubComRemote(pushUrl) &&
            fetchRepo.owner.toLowerCase() === pushRepo.owner.toLowerCase() &&
            fetchRepo.name.toLowerCase() === pushRepo.name.toLowerCase()
        );
    }
    if (!/^https?:\/\//i.test(fetchUrl) && !/^https?:\/\//i.test(pushUrl)) return false;
    return sameGitRepository(fetchRepo, pushRepo);
}

async function revCounts(
    cwd: string,
    targetCommit: string,
    headCommit: string
): Promise<{ behind: number; ahead: number } | undefined> {
    const counts = await gitAnswer(cwd, ['rev-list', '--left-right', '--count', `${targetCommit}...${headCommit}`]);
    const matched = /^(\d+)\s+(\d+)$/.exec(counts ?? '');
    if (!matched) return undefined;
    return { behind: Number(matched[1]), ahead: Number(matched[2]) };
}

/**
 * Periodically fetches `origin` once per repository and updates idle checkouts without overwriting local changes.
 * Pulls the tracked branch before merging the base and pushes existing branches when Sync is enabled.
 */
export class WorktreeAutoUpdate {
    readonly #environment: WriteEnvironment;
    readonly #stopper = new AbortController();
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: Promise<void> | undefined;
    #started = false;
    #hasSwept = false;
    #reconfigurePending = false;
    #intervalMs: number | undefined;

    constructor(
        private readonly services: Services,
        private readonly options: WorktreeAutoUpdateOptions = {}
    ) {
        this.#environment = options.environment ?? services.gitRemote.environment;
    }

    start(): void {
        if (this.#stopper.signal.aborted) return;
        this.#started = true;
        clearTimeout(this.#timer);
        this.#timer = undefined;
        const intervalMs = this.#configuredIntervalMs();
        this.#intervalMs = intervalMs;
        if (intervalMs !== undefined) {
            this.#schedule(this.options.firstDelayMs ?? Math.min(DEFAULT_FIRST_DELAY_MS, intervalMs));
        }
    }

    reconfigure(): void {
        if (!this.#started || this.#stopper.signal.aborted) return;
        const intervalMs = this.#configuredIntervalMs();
        if (intervalMs === this.#intervalMs) return;
        this.#intervalMs = intervalMs;
        clearTimeout(this.#timer);
        this.#timer = undefined;
        if (this.#running) {
            this.#reconfigurePending = true;
            return;
        }
        this.#scheduleNext();
    }

    async stop(): Promise<void> {
        this.#stopper.abort();
        clearTimeout(this.#timer);
        this.#timer = undefined;
        await this.#running?.catch(() => undefined);
    }

    sweep(): Promise<void> {
        return (this.#running ??= this.#sweep().finally(() => {
            this.#running = undefined;
            if (this.#reconfigurePending) {
                this.#reconfigurePending = false;
                if (this.#started && !this.#stopper.signal.aborted && !this.#timer) {
                    this.#scheduleNext();
                }
            }
        }));
    }

    #configuredIntervalMs(): number | undefined {
        try {
            const db = this.services.store.db;
            if (!readGitSmartMode(db)) return undefined;
            const ms = intervalMsFor(readGitAutoUpdateInterval(db));
            if (ms === undefined) return undefined;
            return this.options.intervalMs ?? ms;
        } catch {
            return undefined;
        }
    }

    #scheduleNext(): void {
        const ms = this.#configuredIntervalMs();
        if (ms === undefined) return;
        const delay = this.#hasSwept ? ms : (this.options.firstDelayMs ?? Math.min(DEFAULT_FIRST_DELAY_MS, ms));
        this.#schedule(delay);
    }

    #schedule(ms: number): void {
        if (this.#stopper.signal.aborted) return;
        clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
            this.#timer = undefined;
            const startedAt = performance.now();
            void this.sweep()
                .catch(error => console.warn('[clowdy] Worktree auto-update failed:', error))
                .finally(() => {
                    if (this.#started && !this.#stopper.signal.aborted && !this.#timer) {
                        const nextMs = this.#configuredIntervalMs();
                        if (nextMs !== undefined) {
                            // Keep the cadence measured from the start of a sweep. Skip ticks that elapsed while it ran.
                            const elapsed = performance.now() - startedAt;
                            this.#schedule(nextMs - (elapsed % nextMs));
                        }
                    }
                });
        }, ms);
        this.#timer.unref?.();
    }

    async #sweep(): Promise<void> {
        if (this.#stopper.signal.aborted) return;
        if (this.#configuredIntervalMs() === undefined) return;
        this.#hasSwept = true;

        const { store } = this.services;
        const fetchedRepos = new Map<string, boolean>();
        const visitedPaths = new Map<string, boolean>();
        const checkedDefaultRepos = new Set<string>();

        for (const project of listProjects(store.db)) {
            if (this.#stopper.signal.aborted) return;
            const workspaces = listWorkspacesOfProject(store.db, project.id);

            for (const folder of project.folders) {
                if (this.#stopper.signal.aborted) return;
                if (!(await workingTreeRoot(folder.path))) continue;

                let repoKey: string;
                try {
                    repoKey = await switchRepositoryKey(folder.path);
                } catch {
                    continue;
                }

                if (!fetchedRepos.has(repoKey)) {
                    const fetched = await this.#fetchOrigin(folder.path, repoKey);
                    fetchedRepos.set(repoKey, fetched);
                }
                if (!fetchedRepos.get(repoKey)) continue;

                const mainUpdated = await this.#processMainCheckout(folder, repoKey, visitedPaths);

                if (!checkedDefaultRepos.has(repoKey)) {
                    checkedDefaultRepos.add(repoKey);
                    await this.#advanceUncheckedDefaultBranch(folder);
                }
                if (mainUpdated) {
                    await this.#notifyUpdated(project.id, { folder, path: folder.path });
                } else {
                    // The fetch updated shared refs and the last-fetch time even if the checkout was skipped.
                    this.#emitGitChanged(project.id, folder.id);
                }

                const folderWorkspaces = workspaces.filter(record => record.folderId === folder.id);
                for (const record of folderWorkspaces) {
                    if (this.#stopper.signal.aborted) return;
                    await this.#processWorktree(project, folder, record, repoKey, visitedPaths);
                }
            }
        }
    }

    async #fetchOrigin(cwd: string, repoKey: string): Promise<boolean> {
        try {
            if (!(await gitAnswer(cwd, ['remote', 'get-url', ORIGIN]))) return false;

            return await exclusive(this.services.store, repoKey, this.#stopper.signal, async () => {
                if (this.#stopper.signal.aborted) return false;

                const fetch = () =>
                    this.#runOrigin(cwd, 'read', remote => [
                        'fetch',
                        '--no-recurse-submodules',
                        '--no-tags',
                        '--no-prune',
                        '--no-prune-tags',
                        remote,
                    ]);

                let run = await fetch();
                if (
                    run.code !== 0 &&
                    !run.timedOut &&
                    run.error === undefined &&
                    !this.#stopper.signal.aborted &&
                    REF_RACE.test(`${run.stderr}\n${run.stdout}`)
                ) {
                    run = await fetch();
                }

                if (run.code !== 0 || run.timedOut || run.error !== undefined) return false;
                await rememberFetch(cwd);
                return true;
            });
        } catch {
            return false;
        }
    }

    async #runOrigin(
        cwd: string,
        kind: 'read' | 'write',
        args: (remote: string) => string[],
        mayRun: () => boolean | Promise<boolean> = () => true
    ) {
        const env = await this.#gitEnv(cwd);
        const hasCustomSsh = (await gitLine(cwd, ['config', '--get', 'core.sshCommand'])) !== undefined;
        return this.services.gitRemote.network.run(
            { cwd, remote: ORIGIN },
            kind,
            hasCustomSsh ? env : await prepareSshEnv(env),
            async (config, scoped, remote) => {
                if (this.#stopper.signal.aborted || !(await mayRun())) throw new Error('Background update paused');
                return runGitWrite(cwd, [...config, ...args(remote)], scoped, this.#stopper.signal, FETCH_TIMEOUT_MS);
            }
        );
    }

    async #gitEnv(cwd: string) {
        const env = await this.#environment.of(cwd);
        return { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LANGUAGE: 'C' };
    }

    async #processMainCheckout(
        folder: ProjectFolder,
        repoKey: string,
        visitedPaths: Map<string, boolean>
    ): Promise<boolean> {
        const place: Place = { folder, path: folder.path };
        const checkoutKey = await this.#checkoutPathKey(folder.path);
        if (!checkoutKey) return false;

        const previous = visitedPaths.get(checkoutKey);
        if (previous !== undefined) return previous;

        const updated = await this.#syncCheckout(place, repoKey);
        visitedPaths.set(checkoutKey, updated);

        if (updated) forgetTreeReads();
        return updated;
    }

    async #advanceUncheckedDefaultBranch(folder: ProjectFolder): Promise<void> {
        try {
            const rawDefault = (await baseOf(folder)) ?? (await defaultBranchOf(folder.path));
            if (!rawDefault) return;
            const defaultBranchName = stripOrigin(rawDefault);
            if (!defaultBranchName) return;

            const [originCommit, localCommit] = await Promise.all([
                commitAt(folder.path, `${REMOTE_HEADS}${defaultBranchName}`),
                commitAt(folder.path, `${HEADS}${defaultBranchName}`),
            ]);
            if (!originCommit || !localCommit || originCommit === localCommit) return;

            const holder = await checkoutOf(folder.path, defaultBranchName).catch(() => folder.path);
            if (holder !== undefined) return;

            await tryFastForwardLocalBranch({
                store: this.services.store,
                cwd: folder.path,
                branch: defaultBranchName,
                commit: originCommit,
                signal: this.#stopper.signal,
                environment: this.#environment,
            });
        } catch {
            // Another checkout may have started using the branch.
        }
    }

    async #processWorktree(
        project: Project,
        folder: ProjectFolder,
        record: import('../db/workspaces').WorkspaceRecord,
        repoKey: string,
        visitedPaths: Map<string, boolean>
    ): Promise<void> {
        if (!record.ready) return;
        if (samePlace(record.path, folder.path)) return;
        // Skip non-owner member worktrees: members cannot control git-smart-mode and sweeps must not commit with the owner's identity.
        if (getWorkspaceOwner(this.services.store.db, record.id) !== undefined) return;
        if (!(await workingTreeRoot(record.path))) return;

        // Skip worktrees whose linked chats are all archived so WorktreeCleanup can reclaim them undisturbed.
        // Standalone worktrees (0 chats) and worktrees with at least one unarchived chat are updated.
        const chatIds = chatsOfWorkspace(this.services.store.db, record.id);
        if (chatIds.length > 0) {
            const chats = chatIds
                .map(id => getChat(this.services.store.db, id))
                .filter((chat): chat is Chat => chat !== undefined);
            if (chats.length > 0 && chats.every(chat => chat.archivedAt !== undefined)) return;
        }

        const place: Place = { folder, workspace: record, path: record.path };
        const checkoutKey = await this.#checkoutPathKey(record.path);
        if (!checkoutKey) return;

        if (visitedPaths.has(checkoutKey)) {
            if (visitedPaths.get(checkoutKey) === true) {
                await this.#notifyUpdated(project.id, place);
            }
            return;
        }

        const updated = await this.#syncCheckout(place, repoKey);
        visitedPaths.set(checkoutKey, updated);

        if (updated) {
            forgetTreeReads();
            await this.#notifyUpdated(project.id, place);
        }
    }

    async #syncCheckout(place: Place, repoKey: string): Promise<boolean> {
        const { store } = this.services;
        const cwd = place.path;
        let updated = false;

        try {
            const head = await gitAnswer(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
            const start = await commitAt(cwd, 'HEAD');
            if (!head?.startsWith(HEADS) || !start) return false;

            await exclusive(store, writeLine(place), this.#stopper.signal, () =>
                exclusive(store, repoKey, this.#stopper.signal, async () => {
                    const checkout = { place, branch: head.slice(HEADS.length), commit: start };
                    if (!(await workingTreeRoot(cwd)) || (await switchRepositoryKey(cwd)) !== repoKey) return;
                    if (!(await this.#canWrite(checkout)) || !this.#idle(place)) return;

                    const defaultBranch = await defaultBranchOf(cwd);
                    const onDefault = defaultBranch !== undefined && stripOrigin(defaultBranch) === checkout.branch;
                    const upstream = await this.#upstreamOf(checkout, onDefault);
                    if (upstream && upstream.commit !== start) {
                        const pulled = await this.#merge(checkout, upstream);
                        if (!pulled || pulled === 'conflict') return;
                        checkout.commit = pulled;
                        updated = pulled !== start;
                    }

                    if (onDefault) return;

                    const base = await mergeBaseOf(place, { syncBase: true });
                    if (base.state === 'ready' && stripOrigin(base.name) !== checkout.branch) {
                        const merged = await this.#merge(checkout, base);
                        if (!merged) return;
                        if (merged !== 'conflict') {
                            checkout.commit = merged;
                            updated ||= merged !== start;
                        }
                    }

                    if (upstream && (await this.#push(checkout, upstream))) updated = true;
                })
            );
        } catch {
            // This checkout may have moved, or origin may be temporarily unavailable. Try again next sweep.
        }
        return updated;
    }

    async #upstreamOf({ place, branch }: Checkout, onDefault: boolean): Promise<MergeTarget | undefined> {
        const { path, folder, workspace } = place;
        const projectBase = workspace ? undefined : ((await baseOf(folder)) ?? (await defaultBranchOf(path)));
        if (!onDefault && (!projectBase || stripOrigin(projectBase) !== branch)) {
            if (!(await this.#tracksOwnOrigin(path, branch))) return undefined;
        }

        const ref = `${REMOTE_HEADS}${branch}`;
        const commit = await commitAt(path, ref);
        return commit ? { commit, ref, name: `${ORIGIN}/${branch}` } : undefined;
    }

    async #tracksOwnOrigin(cwd: string, branch: string): Promise<boolean> {
        const tracking = await gitAnswer(cwd, [
            'for-each-ref',
            '--format=%(upstream:remotename) %(upstream:remoteref) %(upstream)',
            `${HEADS}${branch}`,
        ]);
        return tracking === `origin ${HEADS}${branch} ${REMOTE_HEADS}${branch}`;
    }

    async #sameOriginPushTarget(cwd: string): Promise<boolean> {
        const [fetchUrls, pushUrls] = await Promise.all([
            gitRead(cwd, ['remote', 'get-url', '--all', ORIGIN]),
            gitRead(cwd, ['remote', 'get-url', '--push', '--all', ORIGIN]),
        ]);
        const fetchList = nonEmptyLines(fetchUrls);
        const pushList = nonEmptyLines(pushUrls);
        return fetchList.length === 1 && pushList.length === 1 && sameOriginEndpoint(fetchList[0]!, pushList[0]!);
    }

    async #push(checkout: Checkout, upstream: MergeTarget): Promise<boolean> {
        const { place, branch, commit } = checkout;
        if (
            commit === upstream.commit ||
            !readGitAutoSync(this.services.store.db) ||
            placeHasLocalOnlyAutomation(this.services.store.db, place.workspace?.id, place.path)
        ) {
            return false;
        }

        const cwd = place.path;
        const [sameTarget, ancestor] = await Promise.all([
            this.#sameOriginPushTarget(cwd),
            gitRead(cwd, ['--no-replace-objects', 'merge-base', '--is-ancestor', upstream.commit, commit]),
        ]);
        if (!sameTarget || !ancestor.ok) return false;

        const head = await this.#runOrigin(cwd, 'read', remote => ['ls-remote', '--symref', remote, 'HEAD']);
        const remoteDefault = /^ref: (refs\/heads\/[^\t\n]+)\tHEAD$/m.exec(head.stdout)?.[1];
        if (head.code !== 0 || head.timedOut || head.error !== undefined || !remoteDefault) return false;
        if (remoteDefault === `${HEADS}${branch}`) return false;

        // The ancestry check and pinned tips make this strictly fast-forward. The lease
        // rejects a remote ref moved or deleted after the fetch instead of recreating it.
        const pushed = await this.#runOrigin(
            place.path,
            'write',
            remote => [
                '--no-replace-objects',
                'push',
                '--no-force',
                `--force-with-lease=${HEADS}${branch}:${upstream.commit}`,
                '--no-follow-tags',
                '--no-recurse-submodules',
                remote,
                `${commit}:${HEADS}${branch}`,
            ],
            async () =>
                (await this.#sameOriginPushTarget(cwd)) &&
                (await this.#tracksOwnOrigin(cwd, branch)) &&
                (await this.#canWrite(checkout)) &&
                this.#idle(place) &&
                readGitAutoSync(this.services.store.db) &&
                !placeHasLocalOnlyAutomation(this.services.store.db, place.workspace?.id, place.path)
        );
        return pushed.code === 0 && !pushed.timedOut && pushed.error === undefined;
    }

    async #canWrite({ place, branch, commit }: Checkout, target?: MergeTarget): Promise<boolean> {
        const cwd = place.path;
        return (
            this.#configuredIntervalMs() !== undefined &&
            (await operationUnderWay(cwd)) === undefined &&
            // Git rejects merges that would overwrite an untracked path. Tracked and staged changes still block the update.
            (await countChanges(cwd, { includeUntracked: false })) === 0 &&
            (!target?.ref || (await commitAt(cwd, target.ref)) === target.commit) &&
            (await gitAnswer(cwd, ['symbolic-ref', '--quiet', 'HEAD'])) === `${HEADS}${branch}` &&
            (await commitAt(cwd, 'HEAD')) === commit
        );
    }

    #idle(place: Place): boolean {
        if (this.#stopper.signal.aborted) return false;
        const { store } = this.services;
        try {
            assertWorkspaceAvailable(store, place.path);
        } catch {
            return false;
        }
        return !workspacePreparationInProgress(store, place.path) && anyChatsWorkingIn(store, place.path) === 0;
    }

    /** Returns the current tip for a no-op, or undefined when integration was unsafe or failed. */
    async #merge(checkout: Checkout, target: MergeTarget): Promise<string | undefined> {
        const { place, branch, commit } = checkout;
        const cwd = place.path;
        if (commit === target.commit) return commit;

        const counts = await revCounts(cwd, target.commit, commit);
        if (!counts) return undefined;
        if (counts.behind === 0) return commit;
        if (target.ref?.startsWith(REMOTE_HEADS)) {
            // Fetch keeps deleted tracking refs. Verify an incoming remote tip before merging it.
            const ref = `${HEADS}${target.ref.slice(REMOTE_HEADS.length)}`;
            const remoteTip = await this.#runOrigin(cwd, 'read', remote => ['ls-remote', '--refs', remote, ref]);
            if (
                remoteTip.code !== 0 ||
                remoteTip.timedOut ||
                remoteTip.error !== undefined ||
                remoteTip.stdout.trim() !== `${target.commit}\t${ref}`
            )
                return undefined;
        }
        const env = await this.#gitEnv(cwd);

        if (counts.ahead > 0) {
            const shared = await gitRead(cwd, ['merge-base', commit, target.commit]);
            if (!shared.ok) return undefined;

            const check = await runProgram('git', ['merge-tree', '--write-tree', commit, target.commit], {
                cwd,
                env,
                timeoutMs: CHECK_TIMEOUT_MS,
                maxChars: MAX_PRINTED_CHARS,
                signal: this.#stopper.signal,
                stopSignal: 'SIGTERM',
                leftoverGraceMs: LEFTOVER_GRACE_MS,
            });
            if (check.timedOut || check.error !== undefined) return undefined;
            if (check.code === 1) return 'conflict';
            if (check.code !== 0) return undefined;
            await protectIgnoredFiles(cwd, commit, check.stdout.trim(), branch, target.name);
        }

        const mergeArgs = [
            '-c',
            'submodule.recurse=false',
            'merge',
            '--no-autostash',
            '--no-squash',
            '--no-overwrite-ignore',
            ...(counts.ahead === 0
                ? ['--ff-only']
                : ['--ff', '--no-edit', '--commit', '-m', `Merge branch '${target.name}' into ${branch}`]),
            '--',
            target.commit,
        ];

        // Check active runs last. Never interrupt a merge just because the daemon is stopping.
        if (!(await this.#canWrite(checkout, target)) || !this.#idle(place)) return undefined;
        const merged = await runProgram('git', mergeArgs, {
            cwd,
            env,
            timeoutMs: MERGE_TIMEOUT_MS,
            maxChars: MAX_PRINTED_CHARS,
            stopSignal: 'SIGTERM',
            leftoverGraceMs: LEFTOVER_GRACE_MS,
        });

        const mergeHead = await gitRead(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
        if (mergeHead.ok && mergeHead.stdout.trim() !== '') {
            await runProgram('git', ['-c', 'submodule.recurse=false', 'merge', '--abort'], {
                cwd,
                env,
                timeoutMs: ABORT_TIMEOUT_MS,
                maxChars: MAX_PRINTED_CHARS,
                leftoverGraceMs: LEFTOVER_GRACE_MS,
            });
            return undefined;
        }
        if (merged.code !== 0 || merged.timedOut || merged.error !== undefined) return undefined;

        const tip = await commitAt(cwd, 'HEAD');
        if (!tip) return undefined;
        const [keptHead, keptTarget] = await Promise.all([
            gitRead(cwd, ['merge-base', '--is-ancestor', commit, tip]),
            gitRead(cwd, ['merge-base', '--is-ancestor', target.commit, tip]),
        ]);
        return keptHead.ok && keptTarget.ok ? tip : undefined;
    }

    async #checkoutPathKey(path: string): Promise<string | undefined> {
        const real = await placeOf(path);
        return real ? pathKey(real) : undefined;
    }

    async #notifyUpdated(projectId: ProjectId, place: Place): Promise<void> {
        await this.services.pullRequests.forget(place).catch(() => undefined);
        this.#emitGitChanged(projectId, place.folder.id, place.workspace?.id);
    }

    #emitGitChanged(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): void {
        const key = `gitChanged:${folderId}${workspaceId ? `:${workspaceId}` : ''}`;
        this.services.store.tx(() =>
            this.services.store.emit(
                projectId,
                {
                    type: 'git.changed',
                    folderId,
                    ...(workspaceId !== undefined && { workspaceId }),
                },
                key
            )
        );
    }
}
