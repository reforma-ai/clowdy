import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { blockerOf } from '../src/backend/automations/runner';
import { GitHubInstallationIssuer } from '../src/backend/githubIssuer';
import { play } from './automation-devices-fixture';
import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, git, makeRepo, tempDir } from './helpers';
import { organizationDevice } from './organization-github-fixture';

import type { AutomationCheckId, AutomationDevice, AutomationWork } from '@clowdy/protocol';
import type { OrganizationDevice } from './organization-github-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const rootOf = (d: OrganizationDevice) =>
    d.worker.folderLinks(d.f.backendId, d.space.id).find(({ folderId }) => folderId === d.cloudFolderId)?.rootPath;

/** Somebody else brings main of GitHub forward. */
function moveMain(d: OrganizationDevice): string {
    const other = makeRepo(tempDir('elsewhere'), 'elsewhere');
    git(other, 'fetch', '-q', d.bare, 'main');
    git(other, 'checkout', '-q', '-B', 'work', 'FETCH_HEAD');
    writeFileSync(join(other, 'newer.txt'), 'newer\n');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'Newer');
    git(other, 'push', '-q', d.bare, 'work:main');
    return git(other, 'rev-parse', 'HEAD');
}

describe('before there is a chat', () => {
    test('a repository the device does not have is cloned, and the next start brings it up to date', async () => {
        const d = await organizationDevice({ here: false });
        expect(rootOf(d)).toBeUndefined();
        const first = await d.chat();
        const root = rootOf(d)!;
        expect(git(root, 'remote', 'get-url', 'origin')).toBe('https://github.com/acme/app.git');
        expect(git(root, 'log', '-1', '--format=%H')).toBe(d.remoteTip('main')!);
        expect(await first.sh('git push -u origin HEAD')).toMatchObject({ code: 0 });

        const newer = moveMain(d);
        await d.chat();
        expect(git(root, 'rev-parse', 'origin/main')).toBe(newer);
        expect(d.organization.alive()).toEqual([]);
    }, 60_000);

    test('a clone that is refused says why', async () => {
        const d = await organizationDevice({ here: false });
        d.organization.covered.delete('acme/app');
        await expect(d.start()).rejects.toThrow('has no access to this repository');
        expect(rootOf(d)).toBeUndefined();
    }, 60_000);

    test('a clone that is there is worked in although the connection is broken', async () => {
        const d = await organizationDevice();
        d.organization.isInstalled = false;
        expect((await d.start()).chatId).toBeString();
    }, 60_000);
});

describe('whether a device is ready', () => {
    const readiness = async (d: OrganizationDevice) => {
        play(d, { fake: { signIn: { status: 'signed-in' } } }, { state: 'signed-out' });
        const { readiness } = await d.devices.readiness({
            teamId: d.org.id,
            machineId: d.machineId,
            spaceId: d.space.id,
            agents: ['fake'],
        });
        const check = (id: AutomationCheckId) => readiness.checks.find(each => each.id === id);
        return { ...readiness, check };
    };

    test('it is through the connection without anybody signed in, also before the clone', async () => {
        const d = await organizationDevice();
        const there = await readiness(d);
        expect(there.checks.filter(({ answer }) => answer !== 'yes')).toEqual([]);
        expect(there.check('git')).toMatchObject({ answer: 'yes', reason: 'organization_git', subject: 'app' });
        expect(there.pullRequestAccounts).toEqual([{ host: 'github.com', login: 'clowdy-test[bot]' }]);
        // GitHub was asked with tokens that open nothing, and they are over.
        expect([...d.organization.tokens.values()].map(({ permissions }) => permissions)).toEqual([
            { metadata: 'read' },
        ]);
        expect(d.organization.alive()).toEqual([]);

        const away = await organizationDevice({ here: false });
        expect((await readiness(away)).check('project')).toMatchObject({ answer: 'yes', reason: 'will_clone' });
    }, 60_000);

    test.each([
        ['the repository is not in the installation', (d: OrganizationDevice) => d.organization.covered.clear()],
        [
            'the repository has another name',
            (d: OrganizationDevice) => d.organization.renamed.set('acme/app', 'acme/moved'),
        ],
        ['another repository took its name', (d: OrganizationDevice) => d.organization.covered.set('acme/app', 99)],
        [
            'the App may not write',
            (d: OrganizationDevice) => void (d.organization.installation.permissions.contents = 'read'),
        ],
    ])(
        'an administrator is to put it right when %s',
        async (_, breaks) => {
            const d = await organizationDevice();
            breaks(d);
            const broken = await readiness(d);
            expect(broken.check('git')).toMatchObject({ answer: 'no', reason: 'connection_broken', fixedBy: 'admin' });
            expect(broken.check('project')).toMatchObject({ answer: 'yes' });
        },
        60_000
    );

    test('without pull requests in what is allowed, the account of the device is the one that counts', async () => {
        const d = await organizationDevice({ operations: ['clone', 'fetch', 'push'] });
        expect((await readiness(d)).check('git')).toMatchObject({ answer: 'no', reason: 'pull_requests_signed_out' });
    }, 60_000);

    test('a permission that is missing counts only for what needs it', async () => {
        const d = await organizationDevice();
        const { permissions } = d.organization.installation;
        permissions.pull_requests = 'read';
        const { checks, check } = await readiness(d);
        expect(check('git')).toMatchObject({ answer: 'no', reason: 'connection_no_pull_requests', fixedBy: 'admin' });
        const blocks = (result?: AutomationWork['result']) =>
            blockerOf({ readiness: { checks } } as AutomationDevice, { work: result && { result }, flow: [] })?.text;
        for (const result of ['push', 'commit', 'nothing'] as const)
            expect([result, blocks(result)]).toEqual([result, undefined]);
        for (const result of ['pull request', 'merge'] as const)
            expect(blocks(result)).toContain('may not open pull requests');

        // A clone that is not there yet needs only to be read.
        const away = await organizationDevice({ here: false });
        away.organization.installation.permissions.contents = 'read';
        const first = await readiness(away);
        expect(first.check('project')).toMatchObject({ answer: 'yes', reason: 'will_clone' });
        expect(first.check('git')).toMatchObject({ answer: 'no', reason: 'connection_broken' });
    }, 60_000);

    test('GitHub is asked about the folders of a Space side by side', async () => {
        const d = await organizationDevice();
        await d.allow(['clone', 'fetch', 'push'], 'acme/other');
        const made = await d.f.call(d.f.client.token, `/v1/spaces/${d.space.id}/folders`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'other', gitUrl: 'https://github.com/acme/other.git' }),
        });
        expect(made.status).toBe(200);
        await readiness(d);
        expect(d.organization.atOnce).toBe(2);
    }, 60_000);

    test('GitHub is asked once for everybody who wants to know at the same moment, and again after an error', async () => {
        const d = await organizationDevice();
        const asked = spyOn(GitHubInstallationIssuer.prototype, 'check').mockImplementationOnce(async () => {
            // Long enough for the other one to ask as well.
            await Bun.sleep(500);
            throw new Error('Broken');
        });
        cleanup.push(() => asked.mockRestore());
        await Promise.allSettled([readiness(d), readiness(d)]);
        expect(asked).toHaveBeenCalledTimes(1);
        const all = await Promise.all([readiness(d), readiness(d), readiness(d)]);
        expect(all.map(({ check }) => check('git')?.answer)).toEqual(['yes', 'yes', 'yes']);
        expect(asked).toHaveBeenCalledTimes(2);
        expect(d.organization.tokens.size).toBe(1);
    }, 60_000);
});
