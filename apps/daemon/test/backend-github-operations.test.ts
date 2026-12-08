import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendGitHub } from '../src/backend/github';
import { createTeamPullRequest, runTeamGit } from '../src/backend/githubOperations';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';

import type { TeamGitHubIssuer } from '../src/backend/github';
import type { runProgram } from '../src/process/run';

const cleanup: (() => void)[] = [];
afterEach(() => {
    for (const fn of cleanup.splice(0).reverse()) fn();
});
function directory() {
    const cwd = mkdtempSync(join(tmpdir(), 'github-operation-'));
    cleanup.push(() => rmSync(cwd, { recursive: true, force: true }));
    return cwd;
}
function git(cwd: string, ...args: string[]) {
    const result = Bun.spawnSync(['git', ...args], { cwd });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}
for (const operation of ['clone', 'fetch', 'push'] as const)
    test(`team ${operation} uses scoped helper and suppresses process output`, async () => {
        const cwd = directory();
        git(cwd, 'init');
        git(cwd, 'remote', 'add', 'origin', 'https://github.com/org/repo.git');
        let command: string[] = [];
        const program: typeof runProgram = async (name, args, options) => {
            command = [name, ...args];
            expect(JSON.stringify([args, options.env])).not.toContain('fixture-secret');
            expect(args).toContain('credential.helper=');
            return { code: 0, stdout: 'fixture-secret', stderr: 'fixture-secret', timedOut: false };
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
        expect(command.join(' ')).not.toContain('fixture-secret');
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
    const store = new BackendStore(directory());
    cleanup.push(() => store.close());
    const b = store.bootstrap()!;
    const space = store.createSpace(b.client.principal, b.team.id, 'Space');
    const machines = new BackendMachines(store);
    const worker = machines.pair({
        code: machines.createPairing(b.client.principal).code,
        machineKey: 'key',
        name: 'Worker',
        platform: 'linux',
        arch: 'x64',
    });
    machines.setSpaceGrant(b.client.principal, worker.machine.id, space.id, true);
    const github = new BackendGitHub(store);
    github.bindInstallation(b.admin.principal, 1, b.team.id);
    github.put(b.client.principal, space.id, {
        repository: 'org/repo',
        installationId: 1,
        repositoryId: 2,
        operations: ['create_pull_request'],
        revision: 0,
    });
    const lease = github.authorize(b.client.principal, space.id, {
        identity: 'team',
        repository: 'org/repo',
        machineId: worker.machine.id,
        operation: 'create_pull_request',
    });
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
