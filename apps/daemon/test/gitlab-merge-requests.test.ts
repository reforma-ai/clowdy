import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { PullRequests } from '../src/git/nativePullRequest';
import { Glab } from '../src/gitlab/glab';
import { GitLabMergeRequests } from '../src/gitlab/mergeRequests';
import { Store } from '../src/store';
import { GlabStandIn } from './glabFake';
import { cleanTempDirs, git, makeRepo, tempDir } from './helpers';

import type { Place } from '../src/domain/places';

afterAll(cleanTempDirs);

const withStandIns = process.platform !== 'win32' ? describe : describe.skip;

const stops: Array<() => void> = [];

afterEach(() => {
    for (const stop of stops.splice(0)) stop();
});

/** The stand-in `glab` with a pull request reader that finds it; `gh` is never on this machine, so a repository sent to it answers `no_gh`. */
class GitLabStandIn extends GlabStandIn {
    readonly pullRequests: PullRequests;

    constructor(options: ConstructorParameters<typeof GlabStandIn>[0] = {}) {
        super(options);
        this.pullRequests = new PullRequests({
            env: this.env,
            fallbackPaths: [],
            gitlab: new GitLabMergeRequests(this.glab, this.hosts),
        });
        stops.push(() => {
            this.glab.stop();
            this.pullRequests.stop();
        });
    }
}

withStandIns('a site with no CLI', () => {
    test.each([
        ['git@ssh.bitbucket.org:acme/app.git', { host: 'bitbucket.org', owner: 'acme', name: 'app' }],
        ['https://codeberg.org/acme/app.git', { host: 'codeberg.org', owner: 'acme', name: 'app' }],
        ['git@ssh.dev.azure.com:v3/acme/site/app', { host: 'dev.azure.com', owner: 'acme/site/_git', name: 'app' }],
    ])('may push before its form opens, unless the push goes elsewhere: %s', async (address, repo) => {
        const machine = new GitLabStandIn();
        const { path, place } = repoOn(address);

        // `unsupported`, not `no_gh`: GitHub CLI is never asked about it.
        expect(await machine.pullRequests.read(place)).toEqual({
            isRepository: true,
            access: 'unsupported',
            repo,
            siteCreate: true,
        });

        git(path, 'remote', 'set-url', '--push', 'origin', 'git@codeberg.org:other/app.git');
        expect(await machine.pullRequests.read(place)).toEqual({ isRepository: true, access: 'unsupported', repo });
    });
});

withStandIns('the title of a merge request', () => {
    test('is read by its number through glab', async () => {
        const machine = new GitLabStandIn();
        const { place } = repoOn('git@gitlab.com:team/app.git');
        machine.signIn('gitlab.com', 'max');
        machine.reply('gitlab.com', 'projects/team%2Fapp/merge_requests/3', { iid: 3, title: 'fix: round prices' });

        expect(
            await machine.pullRequests.readTitle(place, {
                url: 'https://gitlab.com/team/app/-/merge_requests/3',
                repo: 'team/app',
                number: 3,
                provider: 'gitlab',
            })
        ).toBe('fix: round prices');
    });
});

withStandIns('authenticated host discovery before Changes', () => {
    test('recognizes multiple authenticated hosts despite another failing, and refresh removes stale discoveries', async () => {
        const machine = new GitLabStandIn();
        const { place } = repoOn('git@git.flexbe.net:flexbe/platform/app.git');
        machine.signIn('git.flexbe.net', 'max');
        machine.reply(
            'git.flexbe.net',
            'projects/flexbe%2Fplatform%2Fapp/merge_requests?source_branch=feature&state=all&order_by=created_at&sort=desc&per_page=20',
            []
        );
        machine.reply('git.flexbe.net', 'projects/flexbe%2Fplatform%2Fapp', { default_branch: 'main' });
        writeFileSync(
            join(machine.state, 'auth.json'),
            JSON.stringify({
                code: 1,
                output: 'gitlab.com\n  x API call failed\ngit.flexbe.net\n  ✓ Logged in to git.flexbe.net as max (keyring)\ncode.example.org\n  ✓ Logged in to code.example.org as maria (config file)\n',
            })
        );
        await machine.hosts.refresh();
        expect(await machine.pullRequests.read(place)).toMatchObject({
            provider: 'gitlab',
            access: 'ready',
            gitLabCreate: true,
        });
        expect(machine.hosts.all()).toEqual(['gitlab.com', 'git.flexbe.net', 'code.example.org']);
        machine.hosts.add('manual.example.org');
        writeFileSync(
            join(machine.state, 'auth.json'),
            JSON.stringify({ code: 1, output: 'git.flexbe.net\n  x API call failed\n' })
        );
        expect(await machine.pullRequests.read(place)).toMatchObject({ access: 'unknown_host' });
        expect(machine.hosts.all()).toEqual(['gitlab.com', 'manual.example.org', 'code.example.org']);
        await machine.hosts.refresh();
        expect(machine.hosts.all()).toEqual(['gitlab.com', 'manual.example.org']);
    });

    test('recognizes a signed-in GitLab repository when the all-host check times out', async () => {
        const machine = new GitLabStandIn({ authStatusTimeoutMs: 250 });
        const { place } = repoOn('https://git.flexbe.net/team/app.git');
        machine.signIn('git.flexbe.net', 'max');
        machine.reply('git.flexbe.net', LIST('team%2Fapp'), []);
        machine.reply('git.flexbe.net', 'projects/team%2Fapp', { default_branch: 'main' });
        writeFileSync(join(machine.state, 'auth.json'), JSON.stringify({ code: 1, output: '', delayMs: 5_000 }));
        writeFileSync(
            join(machine.state, 'auth-git.flexbe.net.json'),
            JSON.stringify({ code: 0, output: 'git.flexbe.net\n  ✓ Logged in to git.flexbe.net as max (keyring)\n' })
        );

        await machine.hosts.refresh();
        expect(machine.hosts.holds({ host: 'git.flexbe.net' })).toBe(false);
        expect(await machine.pullRequests.read(place)).toMatchObject({
            provider: 'gitlab',
            access: 'ready',
            gitLabCreate: true,
        });
        expect(machine.calls().filter(call => call.startsWith('auth '))).toEqual([
            'auth status --all',
            'auth status --hostname git.flexbe.net',
        ]);
    });

    test('keeps targeted host changes when an older all-host scan finishes later', async () => {
        const machine = new GitLabStandIn();
        const scan = Promise.withResolvers<Array<{ host: string; login: string }>>();
        const signedOut = { host: 'old.example.org', login: 'max' };
        const signedIn = { host: 'new.example.org', login: 'maria' };
        spyOn(machine.glab, 'authenticatedHosts')
            .mockResolvedValueOnce([signedOut])
            .mockReturnValueOnce(scan.promise)
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([signedIn]);

        await machine.hosts.refresh();
        const readingAll = machine.hosts.refresh();
        await Promise.all([machine.hosts.refresh(signedOut.host), machine.hosts.refresh(signedIn.host)]);
        scan.resolve([signedOut]);
        await readingAll;

        expect(machine.hosts.all()).toEqual(['gitlab.com', signedIn.host]);
    });

    test('skips glab auth status discovery when the host is already registered in custom hosts', async () => {
        const machine = new GitLabStandIn();
        const { place } = repoOn('git@git.flexbe.net:flexbe/platform/app.git');
        const store = new Store(openDatabase(join(tempDir('gitlab-custom-db'), 'db.sqlite')));

        stops.push(() => store.db.close());
        machine.hosts.add('git.flexbe.net');
        machine.signIn('git.flexbe.net', 'max');
        machine.reply(
            'git.flexbe.net',
            'projects/flexbe%2Fplatform%2Fapp/merge_requests?source_branch=feature&state=all&order_by=created_at&sort=desc&per_page=20',
            []
        );
        machine.reply('git.flexbe.net', 'projects/flexbe%2Fplatform%2Fapp', { default_branch: 'main' });
        machine.reply(
            'git.flexbe.net',
            'projects/flexbe%2Fplatform%2Fapp/merge_requests?source_branch=feature&state=opened&order_by=created_at&sort=desc&per_page=100&page=1',
            []
        );
        machine.reply(
            'git.flexbe.net',
            'projects/flexbe%2Fplatform%2Fapp/merge_requests?source_branch=feature&state=merged&order_by=created_at&sort=desc&per_page=100&page=1',
            []
        );
        machine.reply(
            'git.flexbe.net',
            'projects/flexbe%2Fplatform%2Fapp/merge_requests?source_branch=feature&state=closed&order_by=created_at&sort=desc&per_page=100&page=1',
            []
        );

        expect(await machine.pullRequests.read(place)).toMatchObject({
            provider: 'gitlab',
            access: 'ready',
            gitLabCreate: true,
        });
        expect(await machine.pullRequests.readHistory(store, place, 'feature')).toMatchObject({
            provider: 'gitlab',
            access: 'ready',
        });
        expect(machine.calls().filter(call => call.startsWith('auth '))).toEqual([]);
    });

    test('refreshes the login when glab switches accounts on the same host', async () => {
        const machine = new GitLabStandIn();
        const status = join(machine.state, 'auth.json');
        machine.signIn('git.flexbe.net', 'max');
        writeFileSync(
            status,
            JSON.stringify({ code: 0, output: 'git.flexbe.net\n  ✓ Logged in to git.flexbe.net as max (keyring)\n' })
        );
        await machine.hosts.refresh();
        expect(await machine.glab.login('git.flexbe.net')).toEqual({ signedIn: true, login: 'max' });
        machine.signIn('git.flexbe.net', 'maria');
        writeFileSync(
            status,
            JSON.stringify({ code: 0, output: 'git.flexbe.net\n  ✓ Logged in to git.flexbe.net as maria (keyring)\n' })
        );
        await machine.hosts.refresh();
        expect(await machine.glab.login('git.flexbe.net')).toEqual({ signedIn: true, login: 'maria' });
    });

    test.each([
        { code: 2, output: 'git.flexbe.net\n  ✓ Logged in to git.flexbe.net as max (keyring)\n' },
        { code: 1, output: 'git.flexbe.net\n  ✓ Logged in to other.example.org as max (keyring)\n' },
        { code: 1, output: 'github.com\n  ✓ Logged in to github.com as max (keyring)\n' },
        { code: 1, output: 'git.flexbe.net\n  ✓ Logged in to git.flexbe.net as' },
        { code: 0, output: 'git.flexbe.net\n  ✓ Logged in to git.flexbe.net as max (keyring)' },
    ])('rejects untrusted discovery output %#', async auth => {
        const machine = new GitLabStandIn();
        writeFileSync(join(machine.state, 'auth.json'), JSON.stringify(auth));
        await machine.hosts.refresh();
        expect(machine.hosts.all()).toEqual(['gitlab.com']);
    });
});

const placeAt = (path: string): Place => ({ folder: { id: 'fld_test', path }, path });

/** A repository on the branch `feature`, one commit past `main`, with `origin` at `address`. */
function repoOn(address: string): { path: string; place: Place; head: string } {
    const path = makeRepo(tempDir('gitlab-mr-repo'), 'app');

    git(path, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(path, 'feature.txt'), 'one\n');
    git(path, 'add', '.');
    git(path, 'commit', '-q', '-m', 'Feature work');
    git(path, 'remote', 'add', 'origin', address);

    return { path, place: placeAt(path), head: git(path, 'rev-parse', 'HEAD') };
}

/** A merge request as GitLab's REST API lists it. */
function mr(iid: number, fields: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        iid,
        title: `Change ${iid}`,
        state: 'opened',
        draft: false,
        web_url: `https://gitlab.com/acme/platform/app/-/merge_requests/${iid}`,
        source_branch: 'feature',
        target_branch: 'main',
        sha: 'a'.repeat(40),
        updated_at: '2026-12-01T10:00:00Z',
        source_project_id: 1,
        target_project_id: 1,
        detailed_merge_status: 'mergeable',
        ...fields,
    };
}

const LIST = (project: string, branch = 'feature') =>
    `projects/${project}/merge_requests?source_branch=${branch}&state=all&order_by=created_at&sort=desc&per_page=20`;
const PAGE = (project: string, page: number, state = 'all', size = 100) =>
    `projects/${project}/merge_requests?source_branch=feature&state=${state}&order_by=created_at&sort=desc&per_page=${size}&page=${page}`;
const NESTED = 'acme%2Fplatform%2Fapp';

withStandIns('GitLab merge request of a branch', () => {
    test('reads protection for a comparison branch in a nested project', async () => {
        const machine = new GitLabStandIn();
        const { path, place } = repoOn('git@gitlab.com:acme/platform/app.git');
        git(path, 'branch', 'release/next', 'main');
        const tip = git(path, 'rev-parse', 'release/next');
        place.folder.settings = { baseBranch: 'release/next' };
        machine.signIn('gitlab.com');
        machine.reply('gitlab.com', LIST(NESTED), []);
        machine.reply('gitlab.com', `projects/${NESTED}`, { default_branch: 'main' });
        machine.reply('gitlab.com', `projects/${NESTED}/repository/branches/release%2Fnext`, {
            name: 'release/next',
            protected: true,
            commit: { id: tip },
        });

        expect(await machine.pullRequests.read(place, true, 'release/next')).toMatchObject({
            provider: 'gitlab',
            defaultBranch: 'main',
            requestDestination: { name: 'release/next', commit: tip, protection: 'protected' },
        });
    });

    test('reads a nested group project on GitLab.com with its target branch, approvals, mergeability and jobs', async () => {
        const gitlab = new GitLabStandIn();
        const { place, head } = repoOn('git@gitlab.com:acme/platform/app.git');

        gitlab.signIn('gitlab.com');
        gitlab.reply('gitlab.com', LIST(NESTED), [mr(7, { target_branch: 'develop', sha: head })]);
        gitlab.reply('gitlab.com', `projects/${NESTED}`, { default_branch: 'main' });
        gitlab.reply('gitlab.com', `projects/${NESTED}/merge_requests/7`, {
            ...mr(7, { target_branch: 'develop', sha: head, detailed_merge_status: 'not_approved' }),
            head_pipeline: { id: 99, status: 'running' },
        });
        gitlab.reply('gitlab.com', `projects/${NESTED}/merge_requests/7/approvals`, {
            approved: false,
            approvals_left: 1,
            approved_by: [],
        });
        gitlab.reply('gitlab.com', `projects/${NESTED}/pipelines/99/jobs?per_page=100`, [
            { name: 'build', status: 'success', started_at: '2026-12-01T10:01:00Z' },
            { name: 'test', status: 'failed', allow_failure: true, started_at: '2026-12-01T10:02:00Z' },
            { name: 'lint', status: 'running', started_at: '2026-12-01T10:03:00Z' },
            { name: 'deploy', status: 'manual' },
        ]);

        expect(await gitlab.pullRequests.read(place)).toEqual({
            isRepository: true,
            repo: { host: 'gitlab.com', owner: 'acme/platform', name: 'app' },
            provider: 'gitlab',
            gitLabCreate: true,
            access: 'ready',
            pullRequest: {
                number: 7,
                title: 'Change 7',
                url: 'https://gitlab.com/acme/platform/app/-/merge_requests/7',
                state: 'open',
                base: 'develop',
                head: 'feature',
                headCommit: head,
                updatedAt: Date.parse('2026-12-01T10:00:00Z'),
                reviewDecision: 'review_required',
                mergeability: 'blocked',
                checks: { state: 'pending', passing: 2, failing: 0, pending: 1, skipped: 1 },
            },
        });
        expect(
            gitlab
                .calls()
                .filter(call => call !== 'auth status --all')
                .every(call => call.startsWith('api --hostname gitlab.com '))
        ).toBe(true);
    });

    test("chooses the branch's own open merge request over a fork's and an older merged one", async () => {
        const gitlab = new GitLabStandIn();
        const { place } = repoOn('https://gitlab.com/acme/platform/app.git');

        gitlab.signIn('gitlab.com');
        gitlab.reply('gitlab.com', LIST(NESTED), [
            mr(12, { source_project_id: 2 }),
            mr(9, { draft: true, detailed_merge_status: 'draft_status' }),
            mr(4, { state: 'merged' }),
        ]);
        gitlab.reply('gitlab.com', `projects/${NESTED}`, { default_branch: 'main' });
        gitlab.reply('gitlab.com', `projects/${NESTED}/merge_requests/9`, mr(9, { draft: true, head_pipeline: null }));
        gitlab.reply('gitlab.com', `projects/${NESTED}/merge_requests/9/approvals`, { message: 'Forbidden' }, 403);

        const info = await gitlab.pullRequests.read(place);

        expect(info.isRepository && info.pullRequest && [info.pullRequest.number, info.pullRequest.state]).toEqual([
            9,
            'draft',
        ]);
    });

    test('a self-managed host the user added is read with glab on its hostname; one not added never reaches glab', async () => {
        const gitlab = new GitLabStandIn();
        const added = repoOn('https://gitlab.example.com:8443/team/app.git');
        const other = repoOn('https://git.example.org/team/app.git');

        gitlab.hosts.add('gitlab.example.com');
        gitlab.signIn('gitlab.example.com');
        gitlab.reply('gitlab.example.com', LIST('team%2Fapp'), []);
        gitlab.reply('gitlab.example.com', 'projects/team%2Fapp', { default_branch: 'main' });

        const read = await gitlab.pullRequests.read(added.place);
        const unknown = await gitlab.pullRequests.read(other.place);

        expect([
            read.isRepository && [read.provider, read.access, read.pullRequest],
            unknown.isRepository && [unknown.provider, unknown.access],
            gitlab.calls().filter(call => call.startsWith('api ') && !call.includes('gitlab.example.com')),
        ]).toEqual([['gitlab', 'ready', undefined], [undefined, 'no_gh'], []]);
    });

    test.each([
        ['glab is not installed', false, undefined, 'no_gh'],
        ['glab is not signed in on the host', true, 401, 'not_signed_in'],
    ] as const)('%s', async (_name, installed, status, access) => {
        const gitlab = new GitLabStandIn({ installed });
        const { place } = repoOn('git@gitlab.com:acme/platform/app.git');

        if (status) gitlab.reply('gitlab.com', 'user', { message: '401 Unauthorized' }, status);

        const info = await gitlab.pullRequests.read(place);

        expect([
            info.isRepository && info.access,
            gitlab.calls().filter(call => call !== 'auth status --all' && !call.endsWith(' user')),
        ]).toEqual([access, []]);
    });

    test('a login GitLab refuses during the read is not signed in, and a project GitLab does not show is an error', async () => {
        const gitlab = new GitLabStandIn();
        const signedOut = repoOn('git@gitlab.com:acme/platform/app.git');
        const hidden = repoOn('git@gitlab.com:acme/secret.git');

        gitlab.signIn('gitlab.com');
        gitlab.reply('gitlab.com', LIST(NESTED), { message: '401 Unauthorized' }, 401);
        gitlab.reply('gitlab.com', `projects/${NESTED}`, { default_branch: 'main' });

        const refused = await gitlab.pullRequests.read(signedOut.place);

        expect(refused.isRepository && refused.access).toBe('not_signed_in');
        await expect(gitlab.pullRequests.read(hidden.place)).rejects.toThrow(
            "GitLab doesn't show this project to the signed-in account"
        );
    });
});

withStandIns('GitLab merge request history of a branch', () => {
    test('skips older archive pages, keeps the eligible merge and serves that history while offline', async () => {
        const gitlab = new GitLabStandIn();
        const { place } = repoOn('git@gitlab.com:acme/platform/app.git');
        const store = new Store(openDatabase(join(tempDir('gitlab-history-db'), 'db.sqlite')));

        stops.push(() => store.db.close());
        gitlab.signIn('gitlab.com');
        gitlab.reply('gitlab.com', PAGE(NESTED, 1, 'opened', 1), []);
        gitlab.reply('gitlab.com', PAGE(NESTED, 1, 'merged', 1), [mr(100, { state: 'merged' })]);
        const badge = await gitlab.pullRequests.readHistory(store, place, 'feature', 'badge');
        expect([badge.stale, badge.pullRequests.map(pr => pr.number)]).toEqual([undefined, [100]]);

        gitlab.reply(
            'gitlab.com',
            PAGE(NESTED, 1),
            Array.from({ length: 100 }, (_, index) => mr(200 - index, { state: 'closed' }))
        );
        gitlab.reply('gitlab.com', PAGE(NESTED, 1, 'opened'), [mr(99, { source_project_id: 5 })]);
        gitlab.reply('gitlab.com', PAGE(NESTED, 1, 'merged'), [mr(100, { state: 'merged' })]);

        const history = await gitlab.pullRequests.readHistory(store, place, 'feature');

        expect([
            history.provider,
            history.access,
            history.stale,
            history.pullRequests.length,
            history.pullRequests[0]?.number,
            history.pullRequests.at(-1)?.number,
        ]).toEqual(['gitlab', 'ready', undefined, 11, 200, 100]);

        // Signed out since: the kept history is what shows, marked stale.
        gitlab.reply('gitlab.com', 'user', { message: '401 Unauthorized' }, 401);
        gitlab.pullRequests.clearModeCache();

        const stale = await new PullRequests({
            env: () => ({ PATH: gitlab.bin, HOME: gitlab.root }),
            fallbackPaths: [],
            gitlab: new GitLabMergeRequests(
                new Glab({ env: () => ({ PATH: gitlab.bin }), fallbackPaths: [] }),
                gitlab.hosts
            ),
        }).readHistory(store, place, 'feature');

        expect([stale.provider, stale.access, stale.stale, stale.pullRequests.length]).toEqual([
            'gitlab',
            'not_signed_in',
            true,
            11,
        ]);
    });
});
