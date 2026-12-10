import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GitPublish } from '../src/git/nativePublish';
import { PullRequests } from '../src/git/nativePullRequest';
import { GitRemote } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { GlabStandIn } from './glabFake';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const withStandIns = process.platform !== 'win32' ? describe : describe.skip;
const HOST = 'gitlab.example.com';

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** The stand-in `glab`, and a git configuration that sends the host's https addresses to bare repositories on the disk. */
class GitLabMachine extends GlabStandIn {
    readonly remotes = join(this.root, 'remotes');
    readonly gitConfig = join(this.root, 'gitconfig');

    constructor() {
        super();
        mkdirSync(this.remotes);
        writeFileSync(this.gitConfig, `[url "file://${this.remotes}/"]\n\tinsteadOf = https://${HOST}/\n`);
    }

    /** An empty project on the disk at the path GitLab gives it. */
    project(fullPath: string): string {
        const bare = join(this.remotes, `${fullPath}.git`);

        mkdirSync(bare, { recursive: true });
        git(bare, 'init', '-q', '--bare');

        return bare;
    }

    writes = (): WriteEnvironment =>
        new WriteEnvironment({
            env: () => ({
                ...process.env,
                GIT_CONFIG_GLOBAL: this.gitConfig,
                GIT_CONFIG_NOSYSTEM: '1',
                SHELL: '/usr/bin/true',
            }),
        });
}

async function start(machine = new GitLabMachine()) {
    const h = await startHarness({}, { gitEnvironment: machine.writes() });

    harnesses.push(h);

    const publisher = new GitPublish({
        store: h.store,
        pullRequests: new PullRequests({ env: machine.env, fallbackPaths: [] }),
        remote: new GitRemote({ store: h.store, environment: machine.writes() }),
        gitlab: { hosts: machine.hosts, glab: machine.glab },
    });

    return { machine, publisher };
}

function repository(): string {
    const path = makeRepo(tempDir('gitlab-publish'));

    git(path, 'config', 'user.name', 'Test');
    git(path, 'config', 'user.email', 'test@example.com');
    git(path, 'config', 'commit.gpgsign', 'false');

    return path;
}

const placeOf = (path: string) => ({ path, folder: { id: 'f', path } });

withStandIns('publishing to GitLab', () => {
    test('creates a private project in a subgroup of a self-managed host, adds it as origin and publishes the branch', async () => {
        const { machine, publisher } = await start();
        const path = repository();
        const bare = machine.project('acme/team/app');

        machine.hosts.add(HOST);
        machine.signIn(HOST);
        machine.protocol(HOST, 'https');
        machine.reply(HOST, 'namespaces/acme%2Fteam', { id: 42, kind: 'group', full_path: 'acme/team' });
        machine.reply(
            HOST,
            'projects',
            {
                path_with_namespace: 'acme/team/app',
                web_url: `https://${HOST}/acme/team/app`,
                http_url_to_repo: `https://${HOST}/acme/team/app.git`,
                ssh_url_to_repo: `git@${HOST}:acme/team/app.git`,
            },
            201,
            'POST'
        );

        const result = await publisher.publish(placeOf(path), {
            folderId: 'f',
            name: 'app',
            description: 'The app',
            private: true,
            provider: 'gitlab',
            host: HOST,
            namespace: 'acme/team',
        });

        expect([
            result,
            machine.posts().map(post => post.fields),
            git(path, 'remote', 'get-url', 'origin'),
            git(bare, 'rev-parse', 'main') === git(path, 'rev-parse', 'HEAD'),
        ]).toEqual([
            { url: `https://${HOST}/acme/team/app`, remote: `https://${HOST}/acme/team/app.git`, branch: 'main' },
            [{ name: 'app', path: 'app', visibility: 'private', namespace_id: '42', description: 'The app' }],
            `https://${HOST}/acme/team/app.git`,
            true,
        ]);
    });

    test('a name GitLab says is taken is a conflict, and no origin is added', async () => {
        const { machine, publisher } = await start();
        const path = repository();

        machine.signIn('gitlab.com');
        machine.reply(
            'gitlab.com',
            'projects',
            { message: { name: ['has already been taken'], path: ['has already been taken'] } },
            400,
            'POST'
        );

        await expect(
            publisher.publish(placeOf(path), {
                folderId: 'f',
                name: 'app',
                private: false,
                provider: 'gitlab',
                host: 'gitlab.com',
            })
        ).rejects.toThrow('A project named app already exists');
        expect(git(path, 'remote')).toBe('');
    });

    test('an undiscovered host is refused without a host-specific glab call', async () => {
        const { machine, publisher } = await start();

        await expect(
            publisher.publish(placeOf(repository()), {
                folderId: 'f',
                name: 'app',
                private: true,
                provider: 'gitlab',
                host: 'git.example.org',
            })
        ).rejects.toThrow('Add this GitLab host first');
        await expect(publisher.gitLabAccount('git.example.org')).rejects.toThrow('Add this GitLab host first');
        expect(machine.calls().filter(call => call !== 'auth status --all')).toEqual([]);
    });

    test('the account is the glab login on the host and the groups where it may create projects', async () => {
        const { machine, publisher } = await start();

        machine.signIn('gitlab.com', 'octo');
        machine.reply('gitlab.com', 'groups?min_access_level=30&order_by=path&sort=asc&per_page=100&page=1', [
            { full_path: 'acme' },
            { full_path: 'acme/platform' },
        ]);

        expect(await publisher.gitLabAccount('gitlab.com')).toEqual({
            state: 'ready',
            host: 'gitlab.com',
            login: 'octo',
            groups: ['acme', 'acme/platform'],
        });
    });
});
