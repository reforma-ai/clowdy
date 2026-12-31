import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendGitHub } from '../src/backend/github';
import {
    checkTeamPush,
    createTeamPullRequest,
    mergeTeamPullRequest,
    runTeamGit,
} from '../src/backend/githubOperations';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';

import type { TeamGitHubIssuer } from '../src/backend/github';
import type { runProgram } from '../src/process/run';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
function directory() {
    const cwd = mkdtempSync(join(tmpdir(), 'github-operation-'));
    cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
    return cwd;
}
function git(cwd: string, ...args: string[]) {
    // The environment `setup.ts` cleaned: a spawn without one gets the process's first, where the daemon's git wrapper may report a commit to it.
    const result = Bun.spawnSync(['git', ...args], { cwd, env: process.env });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}
for (const operation of ['clone', 'fetch', 'push'] as const)
    test(`team ${operation} uses scoped helper and suppresses process output`, async () => {
        const cwd = directory();
        git(cwd, 'init');
        git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
        let command: string[] = [];
        const afterwards: string[] = [];
        const program: typeof runProgram = async (name, args, options) => {
            // The files of a clone are checked out once the credential is gone: a filter may run for them.
            if (args.includes('checkout') || args.includes('rev-parse')) {
                expect(readdirSync(join(cwd, 'credentials'))).toEqual([]);
                afterwards.push(args.includes('checkout') ? 'checkout' : 'rev-parse');
                return { code: 0, stdout: '', stderr: '', timedOut: false };
            }
            command = [name, ...args];
            expect(JSON.stringify([args, options.env])).not.toContain('fixture-secret');
            expect(args).toContain('credential.helper=');
            expect(args).toContain('http.curloptResolve=');
            expect(args).toContain('core.sshCommand=');
            return {
                code: 0,
                stdout: args.includes('ls-remote') ? 'ref: refs/heads/main\tHEAD\n' : 'fixture-secret',
                stderr: 'fixture-secret',
                timedOut: false,
            };
        };
        expect(
            await runTeamGit(
                {
                    operation,
                    repository: 'org/repo',
                    token: 'fixture-secret',
                    mapping: { cwd, cloneDestination: join(cwd, 'clone'), pushBranch: 'feature' },
                    credentialDirectory: join(cwd, 'credentials'),
                },
                program
            )
        ).toBeUndefined();
        expect(command).toContain(operation);
        expect(command).toContain('--');
        expect(command.includes('--no-checkout')).toBe(operation === 'clone');
        expect(afterwards).toEqual(operation === 'clone' ? ['rev-parse', 'checkout'] : []);
        expect(command.join(' ')).not.toContain('fixture-secret');
    });
test('team delete_branch accepts prefixed branch names like clowdy/team-delete without credential leak', async () => {
    const cwd = directory();
    git(cwd, 'init');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
    let ranArgs: string[] = [];
    let validated = false;
    let effectStarted = false;
    const sha = 'a'.repeat(40);
    const program: typeof runProgram = async (_name, args) => {
        if (args.includes('push') && !args.includes('get-url')) ranArgs = args;
        if (args.includes('get-url'))
            return { code: 0, stdout: 'https://github.com/org/repo.git\n', stderr: '', timedOut: false };
        if (args.includes('ls-remote'))
            return {
                code: 0,
                stdout: `ref: refs/heads/main\tHEAD\n${sha}\trefs/heads/clowdy/team-delete\n`,
                stderr: '',
                timedOut: false,
            };
        return { code: 0, stdout: '', stderr: '', timedOut: false };
    };
    await runTeamGit(
        {
            operation: 'delete_branch',
            repository: 'org/repo',
            token: 'fixture-secret',
            mapping: {
                cwd,
                deleteOrigin: { branch: 'clowdy/team-delete', commit: sha, url: 'https://github.com/org/repo.git' },
                validate: async () => {
                    validated = true;
                },
                beforeEffect: () => {
                    effectStarted = true;
                },
            },
            credentialDirectory: join(cwd, 'credentials'),
        },
        program
    );
    expect(validated).toBe(true);
    expect(effectStarted).toBe(true);
    expect(ranArgs).toContain(':refs/heads/clowdy/team-delete');
});
for (const origin of ['https://github.com/other/repo.git', 'https://example.com/org/repo.git'])
    test(`team fetch refuses unrelated origin ${origin}`, async () => {
        const cwd = directory();
        git(cwd, 'init');
        git(cwd, 'remote', 'add', 'origin', origin);
        let ran = false;
        const program: typeof runProgram = async () => {
            ran = true;
            throw new Error('Must not run');
        };
        await expect(
            runTeamGit(
                {
                    operation: 'fetch',
                    repository: 'org/repo',
                    token: 'fixture-secret',
                    mapping: { cwd },
                    credentialDirectory: join(cwd, 'credentials'),
                },
                program
            )
        ).rejects.toMatchObject({ code: 'forbidden' });
        expect(ran).toBe(false);
    });
test('backend PR consumes repository authorization, uses fixed REST path, returns no upstream result', async () => {
    const store = await BackendStore.openSqlite(directory());
    cleanup.push(() => store.close());
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(tx => machines.createPairing(tx, b.client.principal));
    const worker = await store.db.write(tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'key',
            name: 'Worker',
            platform: 'linux',
            arch: 'x64',
        })
    );
    const github = new BackendGitHub(store);
    await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 1, b.team.id));
    await store.db.write(tx =>
        github.put(tx, b.client.principal, space.id, {
            repository: 'org/repo',
            installationId: 1,
            repositoryId: 2,
            operations: ['create_pull_request'],
            revision: 0,
        })
    );
    const lease = await store.db.write(tx =>
        github.authorize(tx, b.client.principal, space.id, {
            identity: 'team',
            repository: 'org/repo',
            machineId: worker.machine.id,
            operation: 'create_pull_request',
        })
    );
    const issuer: TeamGitHubIssuer = {
        async withToken(_, use) {
            return use('fixture-secret');
        },
    };
    let calls = 0;
    const request = (async (url, options) => {
        calls++;
        expect(String(url)).toBe('https://api.github.com/repos/org/repo/pulls');
        expect(options!.method).toBe('POST');
        expect(options!.redirect).toBe('error');
        expect(new Headers(options!.headers).get('authorization')).toBe('Bearer fixture-secret');
        expect(JSON.parse(options!.body as string)).toEqual({
            title: 'Change',
            body: 'Description',
            head: 'feature',
            base: 'main',
        });
        return Response.json({ html_url: 'fixture-secret' }, { status: 201 });
    }) as typeof fetch;
    expect(() =>
        createTeamPullRequest(
            github,
            issuer,
            worker.credential.principal,
            lease.authorization,
            {
                title: 'Change',
                body: 'Description',
                head: 'feature',
                base: 'main',
                maintainer_can_modify: true,
            } as Parameters<typeof createTeamPullRequest>[4],
            request
        )
    ).toThrow();
    expect(() =>
        createTeamPullRequest(
            github,
            issuer,
            worker.credential.principal,
            lease.authorization,
            { title: 123 } as unknown as Parameters<typeof createTeamPullRequest>[4],
            request
        )
    ).toThrow();
    expect(calls).toBe(0);
    const create = () =>
        createTeamPullRequest(
            github,
            issuer,
            worker.credential.principal,
            lease.authorization,
            { title: 'Change', body: 'Description', head: 'feature', base: 'main' },
            request
        );
    expect(await create()).toBeUndefined();
    await expect(create()).rejects.toMatchObject({ code: 'forbidden' });
    expect(calls).toBe(1);
});

test('backend PR merge consumes merge_pull_request lease, pins 40-digit SHA, and sanitizes rejections', async () => {
    const store = await BackendStore.openSqlite(directory());
    cleanup.push(() => store.close());
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(tx => machines.createPairing(tx, b.client.principal));
    const worker = await store.db.write(tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'key',
            name: 'Worker',
            platform: 'linux',
            arch: 'x64',
        })
    );
    const github = new BackendGitHub(store);
    await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 1, b.team.id));
    await store.db.write(tx =>
        github.put(tx, b.client.principal, space.id, {
            repository: 'org/repo',
            installationId: 1,
            repositoryId: 2,
            operations: ['push', 'merge_pull_request'],
            revision: 0,
        })
    );
    const headSha = 'a'.repeat(40);
    const mergeSha = 'b'.repeat(40);
    let revocations = 0;
    const issuer: TeamGitHubIssuer = {
        async withToken(req, use) {
            expect(req.permissions).toEqual({ contents: 'write' });
            try {
                return await use('fixture-secret');
            } finally {
                revocations++;
            }
        },
    };
    const mintMergeLease = () =>
        store.db.write(tx =>
            github.authorizePullRequestMerge(tx, b.client.principal, space.id, worker.machine.id, 'org/repo')
        );

    let calls = 0;
    const okFetch = (async (url, options) => {
        calls++;
        expect(String(url)).toBe('https://api.github.com/repos/org/repo/pulls/7/merge');
        expect(options!.method).toBe('PUT');
        expect(options!.redirect).toBe('error');
        expect(new Headers(options!.headers).get('authorization')).toBe('Bearer fixture-secret');
        expect(JSON.parse(options!.body as string)).toEqual({ sha: headSha, merge_method: 'squash' });
        return Response.json({ sha: mergeSha, merged: true, message: 'Merged' }, { status: 200 });
    }) as typeof fetch;

    const lease = await mintMergeLease();
    // Invalid payloads are rejected before consuming the lease or calling GitHub.
    for (const bad of [
        { number: 7, sha: headSha, method: 'squash', bypass: true },
        { number: 0, sha: headSha, method: 'squash' },
        { number: 7, sha: 'short', method: 'squash' },
        { number: 7, sha: 'A'.repeat(40), method: 'squash' },
        { number: 7, sha: headSha, method: 'ff' },
    ]) {
        await expect(
            mergeTeamPullRequest(
                github,
                issuer,
                worker.credential.principal,
                lease.authorization,
                bad as Parameters<typeof mergeTeamPullRequest>[4],
                okFetch
            )
        ).rejects.toMatchObject({ code: 'invalid' });
    }
    expect(calls).toBe(0);
    expect(revocations).toBe(0);

    // A regular push lease cannot be passed to mergeTeamPullRequest.
    const pushLease = await store.db.write(tx =>
        github.authorize(tx, b.client.principal, space.id, {
            identity: 'team',
            repository: 'org/repo',
            machineId: worker.machine.id,
            operation: 'push',
        })
    );
    await expect(
        mergeTeamPullRequest(
            github,
            issuer,
            worker.credential.principal,
            pushLease.authorization,
            { number: 7, sha: headSha, method: 'squash' },
            okFetch
        )
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(calls).toBe(0);

    // Valid lease succeeds once and returns only the merge commit SHA.
    expect(
        await mergeTeamPullRequest(
            github,
            issuer,
            worker.credential.principal,
            lease.authorization,
            { number: 7, sha: headSha, method: 'squash' },
            okFetch
        )
    ).toEqual({ sha: mergeSha });
    expect(calls).toBe(1);
    await expect(
        mergeTeamPullRequest(
            github,
            issuer,
            worker.credential.principal,
            lease.authorization,
            { number: 7, sha: headSha, method: 'squash' },
            okFetch
        )
    ).rejects.toMatchObject({ code: 'forbidden' });

    // GitHub 409/405 rejections return sanitized conflict and still revoke the installation token.
    const conflictLease = await mintMergeLease();
    const conflictError = await mergeTeamPullRequest(
        github,
        issuer,
        worker.credential.principal,
        conflictLease.authorization,
        { number: 7, sha: headSha, method: 'merge' },
        (async () =>
            Response.json(
                { message: 'Head branch was modified fixture-secret' },
                { status: 409 }
            )) as unknown as typeof fetch
    ).catch(error => error);
    expect(conflictError).toMatchObject({
        code: 'conflict',
        message: 'Pull request head changed or has merge conflicts',
    });
    expect(String(conflictError)).not.toContain('fixture-secret');

    // GitHub 401 is sanitized as forbidden (never exposed as account login_required conflict).
    const authFailLease = await mintMergeLease();
    const authFailError = await mergeTeamPullRequest(
        github,
        issuer,
        worker.credential.principal,
        authFailLease.authorization,
        { number: 7, sha: headSha, method: 'merge' },
        (async () => Response.json({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
    ).catch(error => error);
    expect(authFailError).toMatchObject({ code: 'forbidden', detail: 'Team GitHub operation failed' });
});

test('team fetch removes a deleted remote base instead of leaving a stale worktree target', async () => {
    const source = directory();
    git(source, 'init', '-b', 'main');
    git(
        source,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'fixture'
    );
    git(source, 'branch', 'deleted');
    const parent = directory();
    const cwd = join(parent, 'clone');
    git(parent, 'clone', source, cwd);
    git(cwd, 'remote', 'set-url', 'origin', 'https://github.com/org/repo.git');
    git(source, 'branch', '-D', 'deleted');
    let localResult: { code: number; stderr: string } | undefined;
    const program: typeof runProgram = async (name, args, options) => {
        expect(args).toContain('--prune');
        const local = args.map(arg =>
            arg.startsWith('remote.clowdy-github-') && arg.includes('.url=') ? arg.replace(/=.*/, `=${source}`) : arg
        );
        const result = Bun.spawnSync([name, '-c', 'protocol.file.allow=always', ...local], {
            cwd: options.cwd,
            env: { ...options.env, GIT_ALLOW_PROTOCOL: 'file' },
        });
        localResult = { code: result.exitCode, stderr: result.stderr.toString() };
        return {
            code: result.exitCode,
            stdout: result.stdout.toString(),
            stderr: result.stderr.toString(),
            timedOut: false,
        };
    };
    await runTeamGit(
        {
            operation: 'fetch',
            repository: 'org/repo',
            token: 'fixture-secret',
            mapping: { cwd },
            credentialDirectory: join(parent, 'credentials'),
        },
        program
    ).catch(error => {
        expect(localResult).toBeDefined();
        expect(localResult).toMatchObject({ code: 0 });
        throw error;
    });
    expect(Bun.spawnSync(['git', 'show-ref', '--verify', 'refs/remotes/origin/deleted'], { cwd }).exitCode).not.toBe(0);
});

test.each([
    ['feature', 'feature', 0, true],
    ['other', 'feature', 0, false],
    ['', 'feature', 1, false],
])('team workspace policy for HEAD %s and workspace %s', async (head, expected, code, allowed) => {
    const program: typeof runProgram = async () => ({ code, stdout: head, stderr: '', timedOut: false });
    const result = checkTeamPush(directory(), expected, program);
    if (allowed) expect(await result).toBe('feature');
    else await expect(result).rejects.toMatchObject({ code: 'forbidden' });
});

test.each(['feature', 'main'])('private repository team push to %s checks authenticated remote HEAD', async branch => {
    const cwd = directory();
    git(cwd, 'init');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/private.git');
    const operations: string[] = [];
    const program: typeof runProgram = async (_name, args) => {
        expect(args.some(arg => arg.startsWith('credential.helper=!sh '))).toBe(true);
        const operation = args.includes('ls-remote') ? 'read' : 'push';
        operations.push(operation);
        return {
            code: 0,
            stdout: operation === 'read' ? 'ref: refs/heads/main\tHEAD\n' : '',
            stderr: '',
            timedOut: false,
        };
    };
    const result = runTeamGit(
        {
            operation: 'push',
            repository: 'org/private',
            token: 'private-repository-token',
            mapping: { cwd, pushBranch: branch },
            credentialDirectory: join(cwd, 'credentials'),
        },
        program
    );
    if (branch === 'main') {
        await expect(result).rejects.toMatchObject({ code: 'forbidden' });
        expect(operations).toEqual(['read']);
    } else {
        await result;
        expect(operations).toEqual(['read', 'push']);
    }
});

test('team fetch refuses custom TLS trust before the Git operation', async () => {
    const cwd = directory();
    git(cwd, 'init');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
    git(cwd, 'config', 'http.sslCAInfo', '/fixture/team-ca');
    let executed = false;
    await expect(
        runTeamGit(
            {
                operation: 'fetch',
                repository: 'org/repo',
                token: 'fixture-secret',
                mapping: { cwd },
                credentialDirectory: join(cwd, 'credentials'),
            },
            async () => {
                executed = true;
                return { code: 0, stdout: '', stderr: '', timedOut: false };
            }
        )
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(executed).toBe(false);
});

test('team fetch refuses a repository proxy before the Git operation', async () => {
    const cwd = directory();
    git(cwd, 'init');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
    git(cwd, 'config', 'http.proxy', 'http://127.0.0.1:1');
    let executed = false;
    await expect(
        runTeamGit(
            {
                operation: 'fetch',
                repository: 'org/repo',
                token: 'fixture-secret',
                mapping: { cwd },
                credentialDirectory: join(cwd, 'credentials'),
            },
            async () => {
                executed = true;
                return { code: 0, stdout: '', stderr: '', timedOut: false };
            }
        )
    ).rejects.toThrow();
    expect(executed).toBe(false);
});

test("team fetch keeps the operator's own CA and proxy settings", async () => {
    const cwd = directory();
    git(cwd, 'init');
    git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
    const global = join(cwd, 'operator.gitconfig');
    writeFileSync(global, '[http]\n\tsslCAInfo = /fixture/operator-ca\n');
    const saved = { global: process.env.GIT_CONFIG_GLOBAL, proxy: process.env.HTTPS_PROXY };
    process.env.GIT_CONFIG_GLOBAL = global;
    process.env.HTTPS_PROXY = 'http://proxy.fixture:3128';
    let env: Record<string, string> | undefined;
    try {
        await runTeamGit(
            {
                operation: 'fetch',
                repository: 'org/repo',
                token: 'fixture-secret',
                mapping: { cwd },
                credentialDirectory: join(cwd, 'credentials'),
            },
            async (_name, _args, options) => {
                env = options.env as Record<string, string>;
                return { code: 0, stdout: '', stderr: '', timedOut: false };
            }
        );
    } finally {
        for (const [key, value] of [
            ['GIT_CONFIG_GLOBAL', saved.global],
            ['HTTPS_PROXY', saved.proxy],
        ] as const)
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
    }
    expect(env?.HTTPS_PROXY).toBe('http://proxy.fixture:3128');
});
