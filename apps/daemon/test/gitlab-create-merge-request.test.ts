import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CreatePullRequests } from '../src/git/nativeCreatePullRequest';
import { GlabStandIn } from './glabFake';
import { cleanTempDirs, git, makeRepo, tempDir } from './helpers';

import type { Place } from '../src/domain/places';

afterAll(cleanTempDirs);

const withStandIns = process.platform !== 'win32' ? describe : describe.skip;

const PROJECT = 'acme%2Fplatform%2Fapp';
const OPEN = `projects/${PROJECT}/merge_requests?state=opened&source_branch=feature&per_page=100`;

let path: string;
let base: string;
let head: string;
let gitlab: GlabStandIn;
let originalPath: string | undefined;

/** The stand-in `gh` first on the daemon's `PATH`: creating on GitLab must never run it. */
const ghMark = () => join(path, '.git', 'gh-ran');

beforeEach(() => {
    path = makeRepo(tempDir('gitlab-create'), 'app');
    base = git(path, 'rev-parse', 'HEAD');
    git(path, 'checkout', '-q', '-b', 'feature');
    git(path, 'commit', '-q', '--allow-empty', '-m', 'Change');
    head = git(path, 'rev-parse', 'HEAD');
    git(path, 'remote', 'add', 'origin', 'git@gitlab.com:acme/platform/app.git');

    const bin = tempDir('gitlab-create-gh');

    writeFileSync(join(bin, 'gh'), `#!/bin/sh\ntouch '${ghMark()}'\nexit 0\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath}`;

    gitlab = new GlabStandIn();
    gitlab.signIn('gitlab.com');
    gitlab.reply('gitlab.com', `projects/${PROJECT}/repository/branches/feature`, { commit: { id: head } });
    gitlab.reply('gitlab.com', `projects/${PROJECT}/repository/branches/main`, { commit: { id: base } });
    gitlab.reply('gitlab.com', OPEN, []);
    gitlab.reply(
        'gitlab.com',
        `projects/${PROJECT}/merge_requests`,
        { iid: 3, web_url: 'https://gitlab.com/acme/platform/app/-/merge_requests/3' },
        201,
        'POST'
    );
});

afterEach(() => {
    expect(existsSync(ghMark())).toBe(false);
    process.env.PATH = originalPath;
    gitlab.glab.stop();
});

const place = (): Place => ({ path, folder: { id: 'f', path } }) as Place;
const target = () => ({ branch: 'feature', commit: head, base: { name: 'main', commit: base }, attribution: true });
const service = () =>
    new CreatePullRequests(
        { setting: id => id === 'codex', gitTextProviders: () => ['codex'] },
        { signedIn: async () => true },
        { generate: async () => ({ title: 'Add the thing', body: 'What changed' }), stop() {} },
        { hosts: gitlab.hosts, glab: gitlab.glab }
    );

withStandIns('creating a GitLab merge request', () => {
    test('posts the agent-written merge request from the branch into the comparison base of a nested group project', async () => {
        const created = await service().create(place(), target(), new AbortController().signal);

        expect([created, gitlab.posts()]).toEqual([
            { url: 'https://gitlab.com/acme/platform/app/-/merge_requests/3' },
            [
                {
                    host: 'gitlab.com',
                    method: 'POST',
                    endpoint: `projects/${PROJECT}/merge_requests`,
                    fields: {
                        source_branch: 'feature',
                        target_branch: 'main',
                        title: 'Add the thing',
                        description: 'What changed\n\nMade with [Clowdy](https://github.com/reforma-ai/clowdy)',
                    },
                },
            ],
        ]);
    });

    test('posts to the published destination explicitly chosen for the merge request', async () => {
        git(path, 'branch', 'release/next', base);
        gitlab.reply('gitlab.com', `projects/${PROJECT}/repository/branches/release%2Fnext`, {
            name: 'release/next',
            commit: { id: base },
        });
        const configured = place();
        configured.folder.settings = { baseBranch: 'main' };

        await service().create(
            configured,
            {
                ...target(),
                destination: true,
                base: { name: 'release/next', commit: base },
                expectedRepository: { host: 'gitlab.com', owner: 'acme/platform', name: 'app' },
            },
            new AbortController().signal
        );
        expect(gitlab.posts()).toEqual([
            expect.objectContaining({ fields: expect.objectContaining({ target_branch: 'release/next' }) }),
        ]);
        expect(configured.folder.settings.baseBranch).toBe('main');
    });

    test('checks only the repository host before creating an MR on a discovered instance', async () => {
        const host = 'git.example.org';
        const url = `https://${host}/acme/platform/app/-/merge_requests/3`;
        git(path, 'remote', 'set-url', 'origin', `git@${host}:acme/platform/app.git`);
        writeFileSync(
            join(gitlab.state, `auth-${host}.json`),
            JSON.stringify({ code: 0, output: `${host}\n  ✓ Logged in to ${host} as maria (keyring)\n` })
        );
        gitlab.reply(host, `projects/${PROJECT}/repository/branches/feature`, { commit: { id: head } });
        gitlab.reply(host, `projects/${PROJECT}/repository/branches/main`, { commit: { id: base } });
        gitlab.reply(host, OPEN, []);
        gitlab.reply(host, `projects/${PROJECT}/merge_requests`, { iid: 3, web_url: url }, 201, 'POST');

        expect(await service().create(place(), target(), new AbortController().signal)).toEqual({ url });
        expect(gitlab.calls().filter(call => call.startsWith('auth '))).toEqual([`auth status --hostname ${host}`]);
        expect(gitlab.posts()).toEqual([expect.objectContaining({ host })]);
    });

    test('refuses when the branch already has an open merge request of its own, but not for a fork', async () => {
        gitlab.reply('gitlab.com', OPEN, [{ iid: 8, source_project_id: 9, target_project_id: 1 }]);

        await service().create(place(), target(), new AbortController().signal);

        gitlab.reply('gitlab.com', OPEN, [{ iid: 9, source_project_id: 1, target_project_id: 1 }]);

        await expect(service().create(place(), target(), new AbortController().signal)).rejects.toThrow(
            'A merge request already exists for this branch; refresh Changes'
        );
    });

    test('refuses a branch GitLab does not have yet', async () => {
        gitlab.reply('gitlab.com', `projects/${PROJECT}/repository/branches/feature`, { message: 'Not Found' }, 404);

        await expect(service().create(place(), target(), new AbortController().signal)).rejects.toThrow(
            'Publish the current branch before creating a merge request'
        );
        expect(gitlab.posts()).toEqual([]);
    });

    test('a login GitLab refuses asks to sign in', async () => {
        gitlab.reply('gitlab.com', OPEN, { message: '401 Unauthorized' }, 401);

        await expect(service().create(place(), target(), new AbortController().signal)).rejects.toThrow(
            'Sign in to GitLab with GitLab CLI'
        );
    });
});
