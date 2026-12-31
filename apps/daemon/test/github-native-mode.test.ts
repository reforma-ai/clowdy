import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { accessProblemOf, GitHubApi } from '../src/github/api';
import { GitHubGitTransport, NO_GITHUB_TOKENS } from '../src/github/gitTransport';
import { GitHubRepositoryModes } from '../src/github/repositoryModes';

const root = mkdtempSync(join(tmpdir(), 'clowdy-native-mode-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const env = { PATH: process.env.PATH ?? '', HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function fixture() {
    const cwd = mkdtempSync(join(root, 'repo-'));
    const git = (...args: string[]) => {
        const result = spawnSync('git', args, { cwd, env });
        if (result.status !== 0) throw new Error('Fixture git failed');
        return result.stdout.toString().trim();
    };
    git('init', '-q');
    git('remote', 'add', 'origin', 'git@github.com:acme/app.git');
    const db = new Database(':memory:');
    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const modes = new GitHubRepositoryModes(db);
    const network = new GitHubGitTransport({ modes, tokens: NO_GITHUB_TOKENS, directory: join(cwd, 'transport') });
    const run = () =>
        network.run({ cwd, remote: 'origin' }, 'read', env, async (config, givenEnv, remote) => ({
            config,
            env: givenEnv,
            remote,
        }));
    return { cwd, git, db, modes, run };
}

test('explicit App mode survives database reopen with canonical identity and native reset', () => {
    const path = join(root, 'preferences.sqlite');
    let db = new Database(path);
    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    let modes = new GitHubRepositoryModes(db);
    expect(modes.read('acme', 'app')).toBe('native');
    modes.write('Acme', 'App', 'app');
    db.close();
    db = new Database(path);
    modes = new GitHubRepositoryModes(db);
    expect(modes.read('acme', 'app')).toBe('app');
    expect(modes.read('acme', 'other')).toBe('native');
    modes.write('acme', 'app', 'native');
    expect(modes.read('ACME', 'APP')).toBe('native');
    db.close();
});

test('explicit App mode denies without grant and native reset restores existing transport', async () => {
    const f = fixture();
    try {
        f.modes.write('acme', 'app', 'app');
        expect(accessProblemOf(await f.run().catch(error => error))).toBe('login_required');
        f.modes.write('acme', 'app', 'native');
        expect(await f.run()).toEqual({ config: [], env, remote: 'origin' });
        f.modes.write('acme', 'app', 'app');
        expect(accessProblemOf(await f.run().catch(error => error))).toBe('login_required');
    } finally {
        f.db.close();
    }
});

test('origin identity changes do not inherit explicit App mode', async () => {
    const f = fixture();
    try {
        f.modes.write('acme', 'app', 'app');
        f.git('remote', 'set-url', 'origin', 'https://github.com/acme/other.git');
        expect(await f.run()).toEqual({ config: [], env, remote: 'origin' });
    } finally {
        f.db.close();
    }
});

test.each(['https://example.com/acme/app.git', 'https://github.com/acme/other.git'])(
    'native mode refuses mixed remote %s',
    async address => {
        const f = fixture();
        try {
            f.modes.write('acme', 'app', 'native');
            f.git('remote', 'set-url', '--push', 'origin', address);
            expect(await f.run().catch(error => error)).toMatchObject({ code: 'conflict' });
        } finally {
            f.db.close();
        }
    }
);

test('non-GitHub transport is unchanged', async () => {
    const f = fixture();
    try {
        f.git('remote', 'set-url', 'origin', 'https://gitlab.com/acme/app.git');
        expect(await f.run()).toEqual({ config: [], env, remote: 'origin' });
    } finally {
        f.db.close();
    }
});

test('native transport errors propagate without retrying with App credentials and API client stays App-only', async () => {
    const f = fixture();
    try {
        f.modes.write('acme', 'app', 'native');
        const denied = new Error('native denied');
        const network = new GitHubGitTransport({ modes: f.modes, tokens: NO_GITHUB_TOKENS, directory: root });
        expect(
            await network
                .run({ cwd: f.cwd, remote: 'origin' }, 'write', env, async () => {
                    throw denied;
                })
                .catch(error => error)
        ).toBe(denied);
        const api = new GitHubApi({
            tokens: NO_GITHUB_TOKENS,
            fetch: (() => {
                throw new Error('API must not reach network');
            }) as unknown as typeof fetch,
        });
        expect(accessProblemOf(await api.repository('acme', 'app', async () => true).catch(error => error))).toBe(
            'login_required'
        );
    } finally {
        f.db.close();
    }
});

test('daemon API defaults to native missing-gh state and switches exclusively to App and back', async () => {
    const { startHarness } = await import('./helpers');
    const { PullRequests } = await import('../src/git/nativePullRequest');
    const f = fixture();
    f.git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'Fixture'
    );
    const nativePullRequests = new PullRequests({ env: () => ({ PATH: root, HOME: root }), fallbackPaths: [] });
    const h = await startHarness({}, { nativePullRequests });
    try {
        const { project } = h.ok('project.add', { folders: [f.cwd] });
        const folderId = project.folders[0].id;
        const path = `/v1/projects/${project.id}/git/github-access`;
        const read = async () =>
            (await h.fetch(`/v1/projects/${project.id}/git/pull-request?folderId=${folderId}`)).json();
        const set = async (mode: string) =>
            h.fetch(path, {
                method: 'POST',
                body: JSON.stringify({
                    folderId,
                    mode,
                    repository: { owner: 'acme', name: 'app' },
                }),
            });
        expect(await read()).toMatchObject({ access: 'no_gh' });
        expect(await (await set('app')).json()).toMatchObject({ mode: 'app', state: 'login_required' });
        const appRead = await read();
        expect(appRead).toMatchObject({ access: 'grant_required' });
        expect(appRead.gitHubCreate).toBeUndefined();
        writeFileSync(join(root, 'gh'), '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\nexit 1\n', { mode: 0o755 });
        expect(await (await set('native')).json()).toMatchObject({ mode: 'native', state: 'login_required' });
        expect(await read()).toMatchObject({ access: 'not_signed_in' });
        f.git('remote', 'set-url', '--push', 'origin', 'https://github.com/acme/other.git');
        expect((await set('app')).status).toBe(409);
    } finally {
        rmSync(join(root, 'gh'), { force: true });
        await h.stop();
        f.db.close();
    }
});

test.skipIf(process.platform === 'win32').each([
    ['pull_request', 'protected'],
    ['deletion', 'unprotected'],
])('native GitHub access reads a branch with the rule %s as %s through gh', async (rule, protection) => {
    const { startHarness } = await import('./helpers');
    const { PullRequests } = await import('../src/git/nativePullRequest');
    const f = fixture();
    const bin = mkdtempSync(join(root, 'branch-protection-gh-'));
    const commit = (message: string) =>
        f.git(
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.com',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '--allow-empty',
            '-m',
            message
        );
    f.git('checkout', '-qb', 'release/next');
    commit('Base');
    f.git('checkout', '-qb', 'feature');
    commit('Feature');
    const publishedTip = f.git('rev-parse', 'refs/heads/release/next');
    writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh
case "$*" in
    --version|'auth status'*) exit 0 ;;
    'api graphql'*) printf '%s\\n' '{"data":{"repository":{"defaultBranchRef":{"name":"release/next"},"pullRequests":{"nodes":[]}}}}' ;;
    'api --hostname github.com repos/acme/app/branches/release%2Fnext') printf '%s\\n' '{"name":"release/next","protected":true,"protection":{"enabled":false},"commit":{"sha":"${publishedTip}"}}' ;;
    'api --hostname github.com repos/acme/app/rules/branches/release%2Fnext?per_page=100') printf '%s\\n' '[{"type":"${rule}"}]' ;;
    *) exit 1 ;;
esac
`,
        { mode: 0o755 }
    );

    const nativePullRequests = new PullRequests({ env: () => ({ PATH: bin, HOME: root }), fallbackPaths: [] });
    const h = await startHarness({}, { nativePullRequests });
    try {
        const { project } = h.ok('project.add', { folders: [f.cwd] });
        const folderId = project.folders[0].id;
        h.ok('project.updateFolder', { projectId: project.id, folderId, settings: { baseBranch: 'release/next' } });
        const response = await h.fetch(
            `/v1/projects/${project.id}/git/pull-request?folderId=${folderId}&destination=release%2Fnext`
        );
        expect(await response.json()).toMatchObject({
            defaultBranch: 'release/next',
            requestDestination: { name: 'release/next', commit: publishedTip, protection },
        });
    } finally {
        await h.stop();
        f.db.close();
    }
});
