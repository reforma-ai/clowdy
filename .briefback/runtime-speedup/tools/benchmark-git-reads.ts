/**
 * Reproducible before/after benchmark for Stage 2 (CLO-957: git reads, worktree lists, status, PR reads, git shim).
 *
 * Usage:
 *   PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.bun/bin" \
 *     bun .briefback/runtime-speedup/tools/benchmark-git-reads.ts --db /tmp/clowdy-perf-git-reads/data/clowdy.db [--before /tmp/clowdy-perf-git-reads/baseline]
 *
 * Never modifies any user repository, index, or live daemon data. Prints only project IDs, counts, timings, and equality checks.
 */
import { Database } from 'bun:sqlite';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

interface SpawnRecord {
    cmd: string;
    ms: number;
}

interface PassMetrics {
    projectId: string;
    folders: number;
    worktrees: number;
    coldMs: number;
    coldSpawns: number;
    warmMs: number;
    warmSpawns: number;
    afterScopedEditMs: number;
    afterScopedEditSpawns: number;
    afterFullForgetMs: number;
    afterFullForgetSpawns: number;
    snapshot: string;
}

interface RunSummary {
    projects: PassMetrics[];
    placeStatus: {
        coldMs: number;
        coldSpawns: number;
        warmMs: number;
        warmSpawns: number;
        snapshot: string;
    } | null;
    folderGit: {
        coldMs: number;
        coldSpawns: number;
        warmMs: number;
        warmSpawns: number;
        snapshot: string;
    } | null;
    baseHintShare: {
        coldMs: number;
        coldSpawns: number;
        warmMs: number;
        warmSpawns: number;
    } | null;
    prReads: {
        coldMs: number;
        coldHttp: number;
        coldGit: number;
        warmMs: number;
        warmHttp: number;
        warmGit: number;
        swrMs: number;
        swrHttpImmediate: number;
        swrGit: number;
        historyColdMs: number;
        historyColdHttp: number;
        historySwrMs: number;
        historySwrHttpImmediate: number;
    };
    shim: {
        realGitP50Ms: number;
        shimP50Ms: number;
        overheadMs: number;
    };
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function argValue(flag: string): string | undefined {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function runSingleWorker(rootDir: string, dbPath: string, privDir: string): Promise<RunSummary> {
    const spawns: SpawnRecord[] = [];
    const realSpawn = Bun.spawn;
    (Bun as unknown as { spawn: typeof Bun.spawn }).spawn = ((...args: Parameters<typeof Bun.spawn>) => {
        const s = performance.now();
        const proc = realSpawn(...args);
        const raw = Array.isArray(args[0]) ? args[0] : args[0].cmd;
        const cmd = raw.filter(x => !x.startsWith('-c') && !x.includes('=')).slice(0, 6).join(' ');
        void proc.exited.then(() => {
            spawns.push({ cmd, ms: performance.now() - s });
        });
        return proc;
    }) as typeof Bun.spawn;

    const daemonSrc = join(rootDir, 'apps/daemon/src');
    const privMod = await import(join(daemonSrc, 'git/privateIndex.ts')).catch(() => null);
    if (privMod?.setPrivateIndexDir) {
        privMod.setPrivateIndexDir(privDir);
    }

    const { projectWorktrees } = await import(join(daemonSrc, 'domain/worktrees.ts'));
    const { forgetTreeReads, folderGit } = await import(join(daemonSrc, 'git/state.ts'));
    const { placeStatus } = await import(join(daemonSrc, 'git/status.ts'));
    const { getProject } = await import(join(daemonSrc, 'db/projects.ts'));
    const { PullRequests } = await import(join(daemonSrc, 'git/pullRequest.ts'));
    const { GitHubGitTransport } = await import(join(daemonSrc, 'github/gitTransport.ts'));
    const { installShim } = await import(join(daemonSrc, 'cli/shim.ts'));
    const { openDatabase } = await import(join(daemonSrc, 'db/connection.ts'));
    const { Store } = await import(join(daemonSrc, 'store.ts'));

    const db = new Database(dbPath, { readonly: true });
    const store = { db, read: <T>(f: () => T) => f() } as never;
    const projects = (db.query('select id from projects').all() as Array<{ id: string }>)
        .map(row => getProject(db, row.id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));

    const results: PassMetrics[] = [];
    let largestProject: (typeof projects)[number] | null = null;
    let largestCount = -1;

    for (const project of projects) {
        // Cold pass
        forgetTreeReads();
        spawns.length = 0;
        const tCold = performance.now();
        const coldGroups = await projectWorktrees(store, project);
        const coldMs = performance.now() - tCold;
        const coldSpawns = spawns.length;

        const worktreeCount = coldGroups.reduce((sum: number, g: { worktrees: unknown[] }) => sum + g.worktrees.length, 0);
        if (worktreeCount > largestCount) {
            largestCount = worktreeCount;
            largestProject = project;
        }

        // Warm pass (immediately after cold)
        spawns.length = 0;
        const tWarm = performance.now();
        const warmGroups = await projectWorktrees(store, project);
        const warmMs = performance.now() - tWarm;
        const warmSpawns = spawns.length;

        // After-scoped-edit pass: invalidate only the primary folder checkout (or full forget if unsupported in baseline)
        const firstWorktreePath = coldGroups[0]?.worktrees?.[0]?.path;
        if (firstWorktreePath && forgetTreeReads.length >= 0) {
            forgetTreeReads(firstWorktreePath);
        } else {
            forgetTreeReads();
        }
        spawns.length = 0;
        const tScoped = performance.now();
        await projectWorktrees(store, project);
        const afterScopedEditMs = performance.now() - tScoped;
        const afterScopedEditSpawns = spawns.length;

        // After full forgetTreeReads() (private index warm, tree cache empty)
        forgetTreeReads();
        spawns.length = 0;
        const tForget = performance.now();
        await projectWorktrees(store, project);
        const afterFullForgetMs = performance.now() - tForget;
        const afterFullForgetSpawns = spawns.length;

        results.push({
            projectId: project.id,
            folders: project.folders.length,
            worktrees: worktreeCount,
            coldMs,
            coldSpawns,
            warmMs,
            warmSpawns,
            afterScopedEditMs,
            afterScopedEditSpawns,
            afterFullForgetMs,
            afterFullForgetSpawns,
            snapshot: JSON.stringify(warmGroups),
        });
    }

    let placeStatusMetrics: RunSummary['placeStatus'] = null;
    let folderGitMetrics: RunSummary['folderGit'] = null;
    let baseHintShare: RunSummary['baseHintShare'] = null;

    if (largestProject) {
        const folder = largestProject.folders[0]!;
        const place = { path: folder.path, folder };

        // Cold placeStatus (on a fresh private index subdir so cold is truly cold)
        const psPriv = join(privDir, 'ps-only');
        if (privMod?.setPrivateIndexDir) privMod.setPrivateIndexDir(psPriv);
        spawns.length = 0;
        const tPsCold = performance.now();
        const ps1 = await placeStatus(place);
        const psColdMs = performance.now() - tPsCold;
        const psColdSpawns = spawns.length;

        spawns.length = 0;
        const tPsWarm = performance.now();
        const ps2 = await placeStatus(place);
        const psWarmMs = performance.now() - tPsWarm;
        const psWarmSpawns = spawns.length;

        placeStatusMetrics = {
            coldMs: psColdMs,
            coldSpawns: psColdSpawns,
            warmMs: psWarmMs,
            warmSpawns: psWarmSpawns,
            snapshot: JSON.stringify(ps2),
        };
        void ps1;

        if (privMod?.setPrivateIndexDir) privMod.setPrivateIndexDir(privDir);

        // folderGit
        forgetTreeReads();
        spawns.length = 0;
        const tFgCold = performance.now();
        const fg1 = await folderGit(folder.path, folder.settings?.baseBranch);
        const fgColdMs = performance.now() - tFgCold;
        const fgColdSpawns = spawns.length;

        spawns.length = 0;
        const tFgWarm = performance.now();
        const fg2 = await folderGit(folder.path, folder.settings?.baseBranch);
        const fgWarmMs = performance.now() - tFgWarm;
        const fgWarmSpawns = spawns.length;

        folderGitMetrics = {
            coldMs: fgColdMs,
            coldSpawns: fgColdSpawns,
            warmMs: fgWarmMs,
            warmSpawns: fgWarmSpawns,
            snapshot: JSON.stringify(fg2),
        };
        void fg1;

        // Measure gitBaseOf / useApp / baseHint share when hints are populated across worktrees
        const tempCred = mkdtempSync(join(tmpdir(), 'clowdy-bench-transport-'));
        try {
            const transport = new GitHubGitTransport({
                tokens: {
                    withRepositoryToken: async () => {
                        throw new Error('unused');
                    },
                    withAccountToken: async () => {
                        throw new Error('unused');
                    },
                    checkRepository: async () => ({ state: 'login_required', installUrl: '' }),
                },
                directory: tempCred,
            });
            const worktreeRows = JSON.parse(results.find(r => r.projectId === largestProject!.id)!.snapshot)
                .flatMap((g: { worktrees: Array<{ path: string }> }) => g.worktrees)
                .filter((w: { missing?: boolean }) => !w.missing);

            const useApp = async (p: { path: string }) => {
                const route = await transport.route({ cwd: p.path, remote: 'origin' }, process.env as Record<string, string>);
                return route !== undefined;
            };

            spawns.length = 0;
            const tHintCold = performance.now();
            for (const row of worktreeRows) {
                await useApp({ path: row.path });
            }
            const hintColdMs = performance.now() - tHintCold;
            const hintColdSpawns = spawns.length;

            spawns.length = 0;
            const tHintWarm = performance.now();
            for (const row of worktreeRows) {
                await useApp({ path: row.path });
            }
            const hintWarmMs = performance.now() - tHintWarm;
            const hintWarmSpawns = spawns.length;

            baseHintShare = {
                coldMs: hintColdMs,
                coldSpawns: hintColdSpawns,
                warmMs: hintWarmMs,
                warmSpawns: hintWarmSpawns,
            };
        } finally {
            rmSync(tempCred, { recursive: true, force: true });
        }
    }

    // Pull request read benchmark against simulated 150ms GitHub API (never hits real network)
    const prBenchDir = mkdtempSync(join(tmpdir(), 'clowdy-bench-pr-'));
    let prReads: RunSummary['prReads'];
    try {
        const repoPath = join(prBenchDir, 'repo');
        mkdirSync(repoPath);
        const runGit = (args: string[]) =>
            Bun.spawnSync(['/opt/homebrew/bin/git', ...args], {
                cwd: repoPath,
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: 'bench',
                    GIT_AUTHOR_EMAIL: 'bench@example.com',
                    GIT_COMMITTER_NAME: 'bench',
                    GIT_COMMITTER_EMAIL: 'bench@example.com',
                },
            });
        runGit(['init', '-q', '-b', 'main']);
        writeFileSync(join(repoPath, 'a.txt'), 'a\n');
        runGit(['add', 'a.txt']);
        runGit(['commit', '-q', '-m', 'init']);
        runGit(['checkout', '-q', '-b', 'feature']);
        writeFileSync(join(repoPath, 'b.txt'), 'b\n');
        runGit(['add', 'b.txt']);
        runGit(['commit', '-q', '-m', 'feat']);
        runGit(['remote', 'add', 'origin', 'https://github.com/acme/app.git']);
        const headOid = runGit(['rev-parse', 'HEAD']).stdout.toString().trim();

        let now = 1_000_000;
        let httpCalls = 0;
        const fakeFetch = (async () => {
            httpCalls++;
            await Bun.sleep(150);
            return Response.json({
                data: {
                    repository: {
                        defaultBranchRef: { name: 'main' },
                        pullRequests: {
                            nodes: [
                                {
                                    number: 42,
                                    title: 'Bench PR',
                                    state: 'OPEN',
                                    url: 'https://github.com/acme/app/pull/42',
                                    isDraft: false,
                                    baseRefName: 'main',
                                    headRefName: 'feature',
                                    headRefOid: headOid,
                                    updatedAt: '2026-12-26T00:00:00Z',
                                    isCrossRepository: false,
                                    headRepositoryOwner: { login: 'acme' },
                                    reviewDecision: 'APPROVED',
                                    mergeStateStatus: 'CLEAN',
                                    mergeable: 'MERGEABLE',
                                    commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
                                },
                            ],
                            pageInfo: { hasNextPage: false, endCursor: null },
                        },
                    },
                },
            });
        }) as unknown as typeof fetch;

        const fakeTokens = {
            withRepositoryToken: async <T>(_o: string, _r: string, fn: (t: string) => Promise<T>) => fn('bench-token'),
            withAccountToken: async <T>(fn: (t: string) => Promise<T>) => fn('bench-token'),
            checkRepository: async () => ({ state: 'granted' as const, installationId: 1, repositoryId: 1 }),
        };

        const prService = new PullRequests({ github: fakeTokens, fetch: fakeFetch, now: () => now });
        const prPlace = { path: repoPath, folder: { id: 'fld_b', name: 'repo', path: repoPath } };
        const prStore = new Store(openDatabase(join(prBenchDir, 'pr.db')));

        // 1. PR read cold
        httpCalls = 0;
        spawns.length = 0;
        const tPrCold = performance.now();
        await prService.read(prPlace);
        const prColdMs = performance.now() - tPrCold;
        const prColdHttp = httpCalls;
        const prColdGit = spawns.length;

        // 2. PR read warm (within 15s)
        httpCalls = 0;
        spawns.length = 0;
        const tPrWarm = performance.now();
        await prService.read(prPlace);
        const prWarmMs = performance.now() - tPrWarm;
        const prWarmHttp = httpCalls;
        const prWarmGit = spawns.length;

        // 3. PR read past 15s (SWR window: 20s)
        now += 20_000;
        httpCalls = 0;
        spawns.length = 0;
        const tPrSwr = performance.now();
        await prService.read(prPlace);
        const prSwrMs = performance.now() - tPrSwr;
        const prSwrHttpImmediate = httpCalls;
        const prSwrGit = spawns.length;
        await Bun.sleep(180); // let background refresh settle before stopping

        // 4. PR history cold + past 30s (SWR window: 35s)
        httpCalls = 0;
        const tHistCold = performance.now();
        await prService.readHistory(prStore, prPlace, 'feature', 'history');
        const historyColdMs = performance.now() - tHistCold;
        const historyColdHttp = httpCalls;

        now += 35_000;
        httpCalls = 0;
        const tHistSwr = performance.now();
        await prService.readHistory(prStore, prPlace, 'feature', 'history');
        const historySwrMs = performance.now() - tHistSwr;
        const historySwrHttpImmediate = httpCalls;
        await Bun.sleep(180);

        prService.stop();
        prStore.db.close();

        prReads = {
            coldMs: prColdMs,
            coldHttp: prColdHttp,
            coldGit: prColdGit,
            warmMs: prWarmMs,
            warmHttp: prWarmHttp,
            warmGit: prWarmGit,
            swrMs: prSwrMs,
            swrHttpImmediate: prSwrHttpImmediate,
            swrGit: prSwrGit,
            historyColdMs,
            historyColdHttp,
            historySwrMs,
            historySwrHttpImmediate,
        };
    } finally {
        rmSync(prBenchDir, { recursive: true, force: true });
    }

    // Shim benchmark (25x real git vs 25x installed git wrapper)
    const shimDir = mkdtempSync(join(tmpdir(), 'clowdy-bench-shim-'));
    let shim: RunSummary['shim'];
    try {
        const installed = installShim(shimDir);
        const gitShim = join(installed.dir, 'git');
        chmodSync(gitShim, 0o755);
        const env = { ...process.env, PATH: `${installed.dir}:/opt/homebrew/bin:/usr/bin:/bin` };
        const realTimes: number[] = [];
        const shimTimes: number[] = [];
        for (let i = 0; i < 25; i++) {
            const t1 = performance.now();
            Bun.spawnSync(['/opt/homebrew/bin/git', 'rev-parse', '--is-inside-work-tree'], {
                env,
                stdout: 'ignore',
                stderr: 'ignore',
            });
            realTimes.push(performance.now() - t1);

            const t2 = performance.now();
            Bun.spawnSync([gitShim, 'rev-parse', '--is-inside-work-tree'], {
                env,
                stdout: 'ignore',
                stderr: 'ignore',
            });
            shimTimes.push(performance.now() - t2);
        }
        const realGitP50Ms = median(realTimes);
        const shimP50Ms = median(shimTimes);
        shim = { realGitP50Ms, shimP50Ms, overheadMs: shimP50Ms - realGitP50Ms };
    } finally {
        rmSync(shimDir, { recursive: true, force: true });
    }

    db.close();
    return {
        projects: results,
        placeStatus: placeStatusMetrics,
        folderGit: folderGitMetrics,
        baseHintShare,
        prReads,
        shim,
    };
}

if (process.argv.includes('--worker')) {
    const root = resolve(argValue('--root') ?? '.');
    const dbPath = argValue('--db')!;
    const privDir = argValue('--priv')!;
    const summary = await runSingleWorker(root, dbPath, privDir);
    process.stdout.write(`__BENCH_JSON__${JSON.stringify(summary)}\n`);
    process.exit(0);
}

// Orchestrator mode: interleave before and after across 3 rounds in clean subprocesses.
const dbPath = argValue('--db');
const beforeRoot = argValue('--before');
const afterRoot = resolve(argValue('--after') ?? '.');
const rounds = Number(argValue('--rounds') ?? '3');

if (!dbPath || !beforeRoot) {
    console.error('Usage: bun benchmark-git-reads.ts --db <cloned.db> --before <baseline-dir> [--after <dir>] [--rounds 3]');
    process.exit(1);
}

const privRoot = mkdtempSync(join(tmpdir(), 'clowdy-bench-priv-'));

async function execWorker(root: string, privDir: string): Promise<RunSummary> {
    const proc = Bun.spawn(
        ['bun', resolve(import.meta.filename), '--worker', '--root', root, '--db', dbPath!, '--priv', privDir],
        {
            env: {
                ...process.env,
                PATH: `/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.HOME}/.bun/bin`,
            },
            stdout: 'pipe',
            stderr: 'pipe',
        }
    );
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    if (code !== 0) {
        throw new Error(`Worker failed for ${root} (exit ${code}):\n${stderr}\n${stdout}`);
    }
    const marker = '__BENCH_JSON__';
    const line = stdout.split('\n').find(l => l.startsWith(marker));
    if (!line) throw new Error(`Missing marker in output for ${root}`);
    return JSON.parse(line.slice(marker.length)) as RunSummary;
}

try {
    const beforeRuns: RunSummary[] = [];
    const afterRuns: RunSummary[] = [];
    for (let r = 0; r < rounds; r++) {
        console.error(`Round ${r + 1}/${rounds}: running BEFORE...`);
        beforeRuns.push(await execWorker(resolve(beforeRoot), join(privRoot, `b-${r}`)));
        console.error(`Round ${r + 1}/${rounds}: running AFTER...`);
        afterRuns.push(await execWorker(afterRoot, join(privRoot, `a-${r}`)));
    }

    // Verify identical output on every project, placeStatus, and folderGit
    const diffs: string[] = [];
    const b0 = beforeRuns[0]!;
    const a0 = afterRuns[0]!;
    for (let i = 0; i < b0.projects.length; i++) {
        const bp = b0.projects[i]!;
        const ap = a0.projects[i]!;
        if (bp.snapshot !== ap.snapshot) {
            diffs.push(`project ${bp.projectId} output mismatch`);
        }
    }
    if (b0.placeStatus?.snapshot !== a0.placeStatus?.snapshot) {
        diffs.push('placeStatus output mismatch');
    }
    if (b0.folderGit?.snapshot !== a0.folderGit?.snapshot) {
        diffs.push('folderGit output mismatch');
    }

    console.log('\n=== OUTPUT EQUALITY ===');
    console.log(diffs.length === 0 ? 'IDENTICAL across all projects, placeStatus, and folderGit' : `DIFFS: ${diffs.join(', ')}`);

    console.log('\n=== WORKTREE LISTS (median of ' + rounds + ' interleaved rounds) ===');
    console.log('project                        wt  | cold (ms/spawns)         | warm (ms/spawns)         | after-edit (ms/spawns)   | full-forget (ms/spawns)');
    for (let i = 0; i < b0.projects.length; i++) {
        const id = b0.projects[i]!.projectId;
        const wt = b0.projects[i]!.worktrees;
        const bCold = Math.round(median(beforeRuns.map(x => x.projects[i]!.coldMs)));
        const aCold = Math.round(median(afterRuns.map(x => x.projects[i]!.coldMs)));
        const bWarm = Math.round(median(beforeRuns.map(x => x.projects[i]!.warmMs)));
        const aWarm = Math.round(median(afterRuns.map(x => x.projects[i]!.warmMs)));
        const bEdit = Math.round(median(beforeRuns.map(x => x.projects[i]!.afterScopedEditMs)));
        const aEdit = Math.round(median(afterRuns.map(x => x.projects[i]!.afterScopedEditMs)));
        const bForg = Math.round(median(beforeRuns.map(x => x.projects[i]!.afterFullForgetMs)));
        const aForg = Math.round(median(afterRuns.map(x => x.projects[i]!.afterFullForgetMs)));
        const bCS = b0.projects[i]!.coldSpawns;
        const aCS = a0.projects[i]!.coldSpawns;
        const bWS = b0.projects[i]!.warmSpawns;
        const aWS = a0.projects[i]!.warmSpawns;
        const bES = b0.projects[i]!.afterScopedEditSpawns;
        const aES = a0.projects[i]!.afterScopedEditSpawns;
        const bFS = b0.projects[i]!.afterFullForgetSpawns;
        const aFS = a0.projects[i]!.afterFullForgetSpawns;
        console.log(
            `${id} ${String(wt).padStart(2)} | ${String(bCold).padStart(4)}/${bCS} -> ${String(aCold).padStart(4)}/${aCS} | ${String(bWarm).padStart(4)}/${bWS} -> ${String(aWarm).padStart(3)}/${aWS} | ${String(bEdit).padStart(4)}/${bES} -> ${String(aEdit).padStart(4)}/${aES} | ${String(bForg).padStart(4)}/${bFS} -> ${String(aForg).padStart(4)}/${aFS}`
        );
    }

    console.log('\n=== PLACE STATUS & FOLDER GIT (largest project, median of ' + rounds + ') ===');
    console.log(
        `placeStatus cold: ${Math.round(median(beforeRuns.map(x => x.placeStatus!.coldMs)))}ms (${b0.placeStatus!.coldSpawns} spawns) -> ${Math.round(median(afterRuns.map(x => x.placeStatus!.coldMs)))}ms (${a0.placeStatus!.coldSpawns} spawns)`
    );
    console.log(
        `placeStatus warm: ${Math.round(median(beforeRuns.map(x => x.placeStatus!.warmMs)))}ms (${b0.placeStatus!.warmSpawns} spawns) -> ${Math.round(median(afterRuns.map(x => x.placeStatus!.warmMs)))}ms (${a0.placeStatus!.warmSpawns} spawns)`
    );
    console.log(
        `folderGit cold:   ${Math.round(median(beforeRuns.map(x => x.folderGit!.coldMs)))}ms (${b0.folderGit!.coldSpawns} spawns) -> ${Math.round(median(afterRuns.map(x => x.folderGit!.coldMs)))}ms (${a0.folderGit!.coldSpawns} spawns)`
    );
    console.log(
        `folderGit warm:   ${Math.round(median(beforeRuns.map(x => x.folderGit!.warmMs)))}ms (${b0.folderGit!.warmSpawns} spawns) -> ${Math.round(median(afterRuns.map(x => x.folderGit!.warmMs)))}ms (${a0.folderGit!.warmSpawns} spawns)`
    );
    console.log(
        `gitBaseOf/useApp (all 13 worktrees) cold: ${Math.round(median(beforeRuns.map(x => x.baseHintShare!.coldMs)))}ms (${b0.baseHintShare!.coldSpawns} spawns) -> ${Math.round(median(afterRuns.map(x => x.baseHintShare!.coldMs)))}ms (${a0.baseHintShare!.coldSpawns} spawns)`
    );
    console.log(
        `gitBaseOf/useApp (all 13 worktrees) warm: ${Math.round(median(beforeRuns.map(x => x.baseHintShare!.warmMs)))}ms (${b0.baseHintShare!.warmSpawns} spawns) -> ${Math.round(median(afterRuns.map(x => x.baseHintShare!.warmMs)))}ms (${a0.baseHintShare!.warmSpawns} spawns)`
    );

    console.log('\n=== PR READS (150ms simulated GitHub latency, median of ' + rounds + ') ===');
    console.log(
        `PR read cold:          ${Math.round(median(beforeRuns.map(x => x.prReads.coldMs)))}ms (${b0.prReads.coldHttp} HTTP, ${b0.prReads.coldGit} git) -> ${Math.round(median(afterRuns.map(x => x.prReads.coldMs)))}ms (${a0.prReads.coldHttp} HTTP, ${a0.prReads.coldGit} git)`
    );
    console.log(
        `PR read warm (<15s):   ${Math.round(median(beforeRuns.map(x => x.prReads.warmMs)))}ms (${b0.prReads.warmHttp} HTTP, ${b0.prReads.warmGit} git) -> ${Math.round(median(afterRuns.map(x => x.prReads.warmMs)))}ms (${a0.prReads.warmHttp} HTTP, ${a0.prReads.warmGit} git)`
    );
    console.log(
        `PR read past 15s (SWR):${Math.round(median(beforeRuns.map(x => x.prReads.swrMs)))}ms (${b0.prReads.swrHttpImmediate} blocking HTTP, ${b0.prReads.swrGit} git) -> ${Math.round(median(afterRuns.map(x => x.prReads.swrMs)))}ms (${a0.prReads.swrHttpImmediate} bg HTTP, ${a0.prReads.swrGit} git)`
    );
    console.log(
        `PR history cold:       ${Math.round(median(beforeRuns.map(x => x.prReads.historyColdMs)))}ms (${b0.prReads.historyColdHttp} HTTP) -> ${Math.round(median(afterRuns.map(x => x.prReads.historyColdMs)))}ms (${a0.prReads.historyColdHttp} HTTP)`
    );
    console.log(
        `PR history past 30s:   ${Math.round(median(beforeRuns.map(x => x.prReads.historySwrMs)))}ms (${b0.prReads.historySwrHttpImmediate} blocking HTTP) -> ${Math.round(median(afterRuns.map(x => x.prReads.historySwrMs)))}ms (${a0.prReads.historySwrHttpImmediate} bg HTTP)`
    );

    console.log('\n=== AGENT GIT WRAPPER SHIM (median of ' + rounds + ') ===');
    console.log(
        `real git p50: ${median(beforeRuns.map(x => x.shim.realGitP50Ms)).toFixed(2)}ms | shim p50: ${median(beforeRuns.map(x => x.shim.shimP50Ms)).toFixed(2)}ms (+${median(beforeRuns.map(x => x.shim.overheadMs)).toFixed(2)}ms) -> ${median(afterRuns.map(x => x.shim.shimP50Ms)).toFixed(2)}ms (+${median(afterRuns.map(x => x.shim.overheadMs)).toFixed(2)}ms)`
    );
} finally {
    rmSync(privRoot, { recursive: true, force: true });
}
