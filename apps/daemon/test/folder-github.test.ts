import { afterAll, afterEach, expect, test } from 'bun:test';

import { DIALECTS } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, git } from './helpers';
import { organizationDevice } from './organization-github-fixture';

import type { OrganizationDevice } from './organization-github-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const ask = async (
    d: OrganizationDevice,
    token = d.f.client.token,
    folder = d.cloudFolderId,
    space: string = d.space.id
) => {
    const response = await d.f.call(token, `/v1/spaces/${space}/folders/${folder}/github`);
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

test.each(DIALECTS)(
    'only an administrator learns what a grant needs, and only for a folder of the Space (%s)',
    async dialect => {
        const d = await organizationDevice({ operations: [], dialect });
        expect(await ask(d)).toEqual({
            status: 200,
            body: {
                repository: 'acme/app',
                installationId: 11,
                repositoryId: 22,
                operations: ['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request'],
            },
        });
        // The ID was read with a token that opens nothing and is over.
        expect([...d.organization.tokens.values()]).toEqual([
            { repository: 'acme/app', permissions: { metadata: 'read' }, isOver: true },
        ]);
        const calls = d.organization.calls.length;
        expect((await ask(d, d.bob.credential.token)).status).toBe(403);
        expect((await ask(d, d.workerToken)).status).toBe(403);
        expect([403, 404]).toContain((await ask(d, d.dan.credential.token)).status);
        expect((await ask(d, undefined, 'another-folder')).status).toBe(404);
        const second = await d.f.store.db.write(tx =>
            d.f.store.createSpace(tx, d.f.client.principal, d.org.id, 'Second')
        );
        expect((await ask(d, undefined, undefined, second.id)).status).toBe(404);
        await d.f.store.db.write(tx =>
            tx.execute('UPDATE space_folders SET "gitUrl"=$1', ['https://gitlab.com/acme/app.git'])
        );
        expect((await ask(d)).status).toBe(404);
        expect(d.organization.calls).toHaveLength(calls);

        // A member cannot set one either.
        const put = await d.f.call(d.bob.credential.token, `/v1/spaces/${d.space.id}/github`, 'PUT', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                repository: 'acme/app',
                installationId: 11,
                repositoryId: 22,
                operations: ['clone'],
                revision: 0,
            }),
        });
        expect(put.status).toBe(403);
    },
    60_000
);

test.each(DIALECTS)(
    'it says why there is no access (%s)',
    async dialect => {
        const d = await organizationDevice({ operations: [], dialect });
        const { organization, connection } = d;
        const reason = async () => (await ask(d)).body;
        organization.installation.permissions.pull_requests = 'read';
        expect(await reason()).toMatchObject({ operations: ['clone', 'fetch', 'push', 'merge_pull_request'] });
        organization.renamed.set('acme/app', 'acme/moved');
        expect(await reason()).toEqual({ repository: 'acme/app', reason: 'not_covered' });
        organization.renamed.clear();
        organization.installation.suspended_at = '2027-01-01T00:00:00Z';
        expect(await reason()).toMatchObject({ reason: 'not_installed' });
        organization.installation.suspended_at = null;

        const bind = (installation: number, team: string | null) =>
            d.f.store.db.write(tx => connection.bindInstallation(tx, d.f.admin.principal, installation, team));
        // The installation that covers it is another Organization's, which is not told.
        const others = await d.f.store.db.write(tx =>
            d.f.store.createTeam(tx, d.f.admin.principal, 'Strangers', d.dan.user.id)
        );
        await bind(11, others.id);
        await bind(12, d.org.id);
        expect(await reason()).toEqual({ repository: 'acme/app', reason: 'not_covered' });
        await bind(12, null);
        expect(await reason()).toEqual({ repository: 'acme/app', reason: 'not_bound' });
    },
    60_000
);

test('an access that was turned off leaves the repository to the device', async () => {
    const d = await organizationDevice();
    await d.allow([]);
    const { sh, path } = await d.chat();
    git(path, 'commit', '-q', '--allow-empty', '-m', 'More work');
    const merge = await sh(`clowdy git pr-merge 1 --sha ${git(path, 'rev-parse', 'HEAD')} --method merge`);
    expect(merge.code).not.toBe(0);
    expect(merge.stderr).toContain('gh pr merge');
    expect((await sh('git push -u origin HEAD')).stderr).toContain('127.0.0.1');
}, 60_000);
