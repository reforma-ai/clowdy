import { getWorkspaceOwner } from '../actor';
import { readGitAutoUpdateInterval, readGitSmartMode } from '../db/appSettings';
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
import { rememberFetch } from '../git/lastFetch';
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

interface UpdateTarget {
    place: Place;
    repoKey: string;
    headBranch: string;
    headCommit: string;
    targetCommit: string;
    targetRef?: string;
    targetLabel: string;
}

function stripOrigin(branch: string): string {
    return branch.replace(/^(?:refs\/remotes\/)?origin\//, '');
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
 * Periodically fetches `origin` once per repository and applies conflict-free local updates to clean, idle main checkouts
 * and active/standalone worktrees while Smart mode and background auto-updates are enabled. Never pushes in the background.
 */
export class WorktreeAutoUpdate {
    readonly #environment: WriteEnvironment;
    readonly #stopper = new AbortController();
    #timer: ReturnType<typeof setTimeout> | undefined;
    #running: Promise<void> | undefined;
    #started = false;
    #hasSwept = false;
    #reconfigurePending = false;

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
        if (intervalMs !== undefined) {
            this.#schedule(this.options.firstDelayMs ?? Math.min(DEFAULT_FIRST_DELAY_MS, intervalMs));
        }
    }

    reconfigure(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        if (!this.#started || this.#stopper.signal.aborted) return;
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
            void this.sweep()
                .catch(error => console.warn('[clowdy] Worktree auto-update failed:', error))
                .finally(() => {
                    if (this.#started && !this.#stopper.signal.aborted && !this.#timer) {
                        const nextMs = this.#configuredIntervalMs();
                        if (nextMs !== undefined) this.#schedule(nextMs);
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
        const advancedDefaultRepos = new Map<string, boolean>();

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

                const mainUpdated = await this.#processMainCheckout(project, folder, repoKey, visitedPaths);

                if (!advancedDefaultRepos.has(repoKey)) {
                    advancedDefaultRepos.set(repoKey, await this.#advanceUncheckedDefaultBranch(folder));
                }
                if (advancedDefaultRepos.get(repoKey) === true && !mainUpdated) {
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
            const originUrl = await gitAnswer(cwd, ['remote', 'get-url', ORIGIN]);
            if (!originUrl) return false;

            return await exclusive(this.services.store, repoKey, this.#stopper.signal, async () => {
                if (this.#stopper.signal.aborted) return false;

                const baseEnv = await this.#environment.of(cwd);
                const hasCustomSsh = (await gitLine(cwd, ['config', '--get', 'core.sshCommand'])) !== undefined;
                const env = hasCustomSsh
                    ? { ...baseEnv, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LANGUAGE: 'C' }
                    : await prepareSshEnv(baseEnv);

                const doFetch = () =>
                    this.services.gitRemote.network.run(
                        { cwd, remote: ORIGIN },
                        'read',
                        env,
                        (config, scoped, remote) =>
                            runGitWrite(
                                cwd,
                                [
                                    ...config,
                                    'fetch',
                                    '--no-recurse-submodules',
                                    '--no-tags',
                                    '--no-prune',
                                    '--no-prune-tags',
                                    remote,
                                ],
                                scoped,
                                this.#stopper.signal,
                                FETCH_TIMEOUT_MS
                            )
                    );

                let run = await doFetch();
                if (
                    run.code !== 0 &&
                    !run.timedOut &&
                    run.error === undefined &&
                    !this.#stopper.signal.aborted &&
                    REF_RACE.test(`${run.stderr}\n${run.stdout}`)
                ) {
                    run = await doFetch();
                }

                if (run.code !== 0 || run.timedOut || run.error !== undefined) return false;
                await rememberFetch(cwd);
                return true;
            });
        } catch {
            return false;
        }
    }

    async #processMainCheckout(
        project: Project,
        folder: ProjectFolder,
        repoKey: string,
        visitedPaths: Map<string, boolean>
    ): Promise<boolean> {
        const place: Place = { folder, path: folder.path };
        const checkoutKey = await this.#checkoutPathKey(folder.path);
        if (!checkoutKey) return false;

        if (visitedPaths.has(checkoutKey)) {
            const wasUpdated = visitedPaths.get(checkoutKey) === true;
            if (wasUpdated) {
                await this.#notifyUpdated(project.id, place);
            }
            return wasUpdated;
        }

        const target = await this.#resolveMainTarget(place, repoKey);
        const updated = target ? await this.#updateCheckout(target) : false;
        visitedPaths.set(checkoutKey, updated);

        if (updated) {
            forgetTreeReads();
            await this.#notifyUpdated(project.id, place);
        }
        return updated;
    }

    async #resolveMainTarget(place: Place, repoKey: string): Promise<UpdateTarget | undefined> {
        try {
            const cwd = place.path;
            const headRef = await gitAnswer(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
            if (!headRef?.startsWith(HEADS)) return undefined;
            const headBranch = headRef.slice(HEADS.length);
            const headCommit = await commitAt(cwd, 'HEAD');
            if (!headCommit) return undefined;

            const rawDefault = (await baseOf(place.folder)) ?? (await defaultBranchOf(cwd));
            const defaultBranchName = rawDefault ? stripOrigin(rawDefault) : undefined;

            if (defaultBranchName && headBranch === defaultBranchName) {
                const remoteName = await gitAnswer(cwd, ['config', '--get', `branch.${headBranch}.remote`]);
                const mergeRef = await gitAnswer(cwd, ['config', '--get', `branch.${headBranch}.merge`]);
                // Match `ownName` in remote.ts: only use configured upstream when it tracks the same branch name on origin.
                const upstreamBranch =
                    remoteName === ORIGIN && mergeRef === `${HEADS}${headBranch}`
                        ? mergeRef.slice(HEADS.length)
                        : headBranch;
                const targetRef = `${REMOTE_HEADS}${upstreamBranch}`;
                const targetCommit = await commitAt(cwd, targetRef);
                if (!targetCommit) return undefined;
                return {
                    place,
                    repoKey,
                    headBranch,
                    headCommit,
                    targetCommit,
                    targetRef,
                    targetLabel: `${ORIGIN}/${upstreamBranch}`,
                };
            }

            const base = await mergeBaseOf(place, { syncBase: true });
            if (base.state !== 'ready') return undefined;
            const baseName = stripOrigin(base.name);
            if (headBranch === baseName || headBranch === base.name) return undefined;

            return {
                place,
                repoKey,
                headBranch,
                headCommit,
                targetCommit: base.commit,
                targetRef: base.ref,
                targetLabel: base.name,
            };
        } catch {
            return undefined;
        }
    }

    async #advanceUncheckedDefaultBranch(folder: ProjectFolder): Promise<boolean> {
        try {
            const rawDefault = (await baseOf(folder)) ?? (await defaultBranchOf(folder.path));
            if (!rawDefault) return false;
            const defaultBranchName = stripOrigin(rawDefault);
            if (!defaultBranchName) return false;

            const [originCommit, localCommit] = await Promise.all([
                commitAt(folder.path, `${REMOTE_HEADS}${defaultBranchName}`),
                commitAt(folder.path, `${HEADS}${defaultBranchName}`),
            ]);
            if (!originCommit || !localCommit || originCommit === localCommit) return false;

            const holder = await checkoutOf(folder.path, defaultBranchName).catch(() => folder.path);
            if (holder !== undefined) return false;

            const outcome = await tryFastForwardLocalBranch({
                store: this.services.store,
                cwd: folder.path,
                branch: defaultBranchName,
                commit: originCommit,
                signal: this.#stopper.signal,
                environment: this.#environment,
            });
            return outcome.status === 'advanced';
        } catch {
            return false;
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

        const target = await this.#resolveWorktreeTarget(place, repoKey);
        const updated = target ? await this.#updateCheckout(target) : false;
        visitedPaths.set(checkoutKey, updated);

        if (updated) {
            forgetTreeReads();
            await this.#notifyUpdated(project.id, place);
        }
    }

    async #resolveWorktreeTarget(place: Place, repoKey: string): Promise<UpdateTarget | undefined> {
        try {
            const cwd = place.path;
            const headRef = await gitAnswer(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
            if (!headRef?.startsWith(HEADS)) return undefined;
            const headBranch = headRef.slice(HEADS.length);
            const headCommit = await commitAt(cwd, 'HEAD');
            if (!headCommit) return undefined;

            const base = await mergeBaseOf(place, { syncBase: true });
            if (base.state !== 'ready') return undefined;
            const baseName = stripOrigin(base.name);
            if (headBranch === baseName || headBranch === base.name) return undefined;

            return {
                place,
                repoKey,
                headBranch,
                headCommit,
                targetCommit: base.commit,
                targetRef: base.ref,
                targetLabel: base.name,
            };
        } catch {
            return undefined;
        }
    }

    async #updateCheckout(target: UpdateTarget): Promise<boolean> {
        const { place, repoKey, headBranch, headCommit, targetCommit, targetRef, targetLabel } = target;
        const { store } = this.services;

        if (headCommit === targetCommit) return false;
        const preCounts = await revCounts(place.path, targetCommit, headCommit);
        if (!preCounts || preCounts.behind === 0) return false;

        try {
            return await exclusive(store, writeLine(place), this.#stopper.signal, () =>
                exclusive(store, repoKey, this.#stopper.signal, async () => {
                    if (this.#stopper.signal.aborted) return false;
                    if (!(await workingTreeRoot(place.path))) return false;
                    if ((await switchRepositoryKey(place.path)) !== repoKey) return false;

                    if ((await gitAnswer(place.path, ['symbolic-ref', '--quiet', 'HEAD'])) !== `${HEADS}${headBranch}`)
                        return false;
                    if ((await commitAt(place.path, 'HEAD')) !== headCommit) return false;
                    if (targetRef !== undefined && (await commitAt(place.path, targetRef)) !== targetCommit)
                        return false;
                    if (targetRef === undefined && (await commitAt(place.path, targetCommit)) !== targetCommit)
                        return false;

                    const counts = await revCounts(place.path, targetCommit, headCommit);
                    if (!counts || counts.behind === 0) return false;

                    if (counts.ahead > 0) {
                        const shared = await gitRead(place.path, ['merge-base', headCommit, targetCommit]);
                        if (!shared.ok) return false;
                    }

                    if ((await operationUnderWay(place.path)) !== undefined) return false;
                    if ((await countChanges(place.path)) !== 0) return false;

                    const baseEnv = await this.#environment.of(place.path);
                    const env = { ...baseEnv, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LANGUAGE: 'C' };

                    if (counts.ahead > 0) {
                        const check = await runProgram(
                            'git',
                            ['merge-tree', '--write-tree', headCommit, targetCommit],
                            {
                                cwd: place.path,
                                env,
                                timeoutMs: CHECK_TIMEOUT_MS,
                                maxChars: MAX_PRINTED_CHARS,
                                signal: this.#stopper.signal,
                                stopSignal: 'SIGTERM',
                                leftoverGraceMs: LEFTOVER_GRACE_MS,
                            }
                        );
                        if (check.code !== 0 || check.timedOut || check.error !== undefined) return false;
                    }

                    // Check active orchestrator runs LAST with nothing awaited between this check and spawning git.
                    if (this.#stopper.signal.aborted) return false;
                    try {
                        assertWorkspaceAvailable(store, place.path);
                    } catch {
                        return false;
                    }
                    if (workspacePreparationInProgress(store, place.path) || anyChatsWorkingIn(store, place.path) > 0)
                        return false;

                    const mergeArgs =
                        counts.ahead === 0
                            ? [
                                  '-c',
                                  'submodule.recurse=false',
                                  'merge',
                                  '--ff-only',
                                  '--no-autostash',
                                  '--no-squash',
                                  '--no-overwrite-ignore',
                                  '--',
                                  targetCommit,
                              ]
                            : [
                                  '-c',
                                  'submodule.recurse=false',
                                  'merge',
                                  '--ff',
                                  '--no-edit',
                                  '--no-autostash',
                                  '--no-overwrite-ignore',
                                  '--no-squash',
                                  '--commit',
                                  '-m',
                                  `Merge branch '${targetLabel}' into ${headBranch}`,
                                  '--',
                                  targetCommit,
                              ];

                    // Never pass `#stopper.signal` to git merge so daemon shutdown cannot leave a half-merged tree.
                    const merged = await runProgram('git', mergeArgs, {
                        cwd: place.path,
                        env,
                        timeoutMs: MERGE_TIMEOUT_MS,
                        maxChars: MAX_PRINTED_CHARS,
                        stopSignal: 'SIGTERM',
                        leftoverGraceMs: LEFTOVER_GRACE_MS,
                    });

                    const mergeHead = await gitRead(place.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
                    const mergeInProgress = mergeHead.ok && mergeHead.stdout.trim() !== '';

                    if (merged.code !== 0 || mergeInProgress) {
                        if (mergeInProgress) {
                            await runProgram('git', ['-c', 'submodule.recurse=false', 'merge', '--abort'], {
                                cwd: place.path,
                                env,
                                timeoutMs: ABORT_TIMEOUT_MS,
                                maxChars: MAX_PRINTED_CHARS,
                                stopSignal: 'SIGTERM',
                                leftoverGraceMs: LEFTOVER_GRACE_MS,
                            });
                        }
                        return false;
                    }

                    const newCommit = await commitAt(place.path, 'HEAD');
                    return newCommit !== undefined && newCommit !== headCommit;
                })
            );
        } catch {
            return false;
        }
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
