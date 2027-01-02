import { afterEach, describe, expect, test } from 'bun:test';

import { pullRequestEvent } from '../../../packages/integrations/src/github/payloads';
import { BackendGitHub } from '../src/backend/github';
import { SIGN_IN_LIFETIME_MS } from '../src/backend/integrations/signIns';
import { DIALECTS, type Dialect } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { withGitHub } from './github-module-fixture';

import type { IntegrationSignInAccounts, IntegrationsList } from '@clowdy/protocol';

afterEach(closeFixtures);

type Fixture = Awaited<ReturnType<typeof withGitHub>>;
type Browser = Awaited<ReturnType<Fixture['browser']>>;

async function fixture(dialect: Dialect, options: { callMs?: number } = {}) {
    const d = await withGitHub(dialect, options);
    const page = await d.browser(d.user.id);
    const begin = async (browser: Browser = page, organization = d.org.id) =>
        d.ok(await browser<{ url: string }>('/begin', { service: 'github', organization })).url;
    const back = (address: string, login: string) =>
        Object.fromEntries(d.github.agree(address, login).searchParams) as { state: string; code: string };
    /** The whole walk to the list, as `login` on GitHub. */
    const walk = async (login: string, browser: Browser = page, organization = d.org.id) =>
        d.ok(await browser<IntegrationSignInAccounts>('/finish', back(await begin(browser, organization), login)));
    const asked = async (path: string, body?: object, browser: Browser = page): Promise<any> =>
        d.ok(await browser<any>(path, body));
    const choose = (state: string, account: string, browser: Browser = page) =>
        browser<any>('/choose', { state, account });
    const chosen = (state: string, account: string, browser: Browser = page) =>
        asked('/choose', { state, account }, browser);
    const bound = () =>
        d.rows<{ id: number; team: string }>(
            'SELECT CAST("installationId" AS TEXT) AS id, "teamId" AS team FROM github_installations'
        );
    const list = async (teamId = d.org.id) =>
        d.ok(await d.api<IntegrationsList>(d.people.alice.token, 'GET', '', teamId)).connections;
    /** How often what the app shows of automations changed. */
    const revision = async () =>
        Number(
            (
                await d.rows<{ n: number }>('SELECT automations AS n FROM automation_spaces WHERE "spaceId"=$1', [
                    d.space.id,
                ])
            )[0]?.n ?? 0
        );
    return { ...d, revision, page, asked, chosen, begin, back, walk, choose, bound, list };
}

describe.each(DIALECTS)('connecting GitHub in the browser on %s', dialect => {
    test('an owner of the organization connects it, and its events are heard', async () => {
        const d = await fixture(dialect);
        expect(await d.asked(`?service=github&organization=${d.org.id}`)).toEqual({
            service: 'GitHub',
            organization: 'Shared',
            addAddress: 'https://github.com/apps/clowdy-test/installations/new',
        });
        const { connectAt } = d.ok(await d.api<IntegrationsList>(d.people.alice.token, 'GET'));
        expect(connectAt).toEqual({
            github: `http://127.0.0.1:${d.server.port}/connect/github?organization=${d.org.id}`,
        });

        const found = await d.walk('ann');
        expect(found.accounts).toEqual([{ key: '11', name: 'acme' }]);
        expect(await d.list()).toEqual([]);
        expect(await d.chosen(found.state, '11')).toEqual({ name: 'acme' });

        expect(await d.list()).toEqual([
            { id: expect.any(String), service: 'github', name: 'acme', account: 'acme', createdAt: d.clock.now },
        ]);
        expect(await d.bound()).toEqual([{ id: '11', team: d.org.id }] as never);
        // No token of the person outlives the question, and none is kept.
        expect(d.github.alive()).toEqual([]);
        await d.deliver(pullRequestEvent('closed'));
        await d.automate();
        await d.deliver(pullRequestEvent('opened'));
        expect((await d.list())[0]!.lastEventAt).toBe(d.clock.now);
        expect((await d.walk('ann')).accounts).toEqual([{ key: '11', name: 'acme', taken: 'here' }]);
    });

    test('who only works in the repositories, or only is an owner to be, is offered nothing', async () => {
        const d = await fixture(dialect);
        expect((await d.walk('tom')).accounts).toEqual([]);
        const ann = d.github.people[0]!;
        ann.organizations!.acme = { role: 'admin', state: 'pending' };
        expect((await d.walk('ann')).accounts).toEqual([]);
        ann.organizations!.acme = { role: 'admin' };
        // Another App, and one that the owner has switched off.
        d.github.installations.set(11, { account: 'acme', appId: 8 });
        expect((await d.walk('ann')).accounts).toEqual([]);
        d.github.installations.set(11, { account: 'acme', isSuspended: true });
        expect((await d.walk('ann')).accounts).toEqual([]);
        // Somebody else's own account, where they were given a repository, and their own.
        d.github.installations.set(13, { account: 'ann' });
        d.github.people[1]!.sees = [13];
        expect((await d.walk('tom')).accounts).toEqual([]);
        ann.sees = [13];
        expect((await d.walk('ann')).accounts).toEqual([{ key: '13', name: 'ann' }]);
        expect(d.github.alive()).toEqual([]);
    });

    test('somebody in many organizations gets through, and a GitHub that is too slow leaves no token', async () => {
        const d = await fixture(dialect, { callMs: 1000 });
        const ann = d.github.people[0]!;
        ann.sees = Array.from({ length: 30 }, (_, at) => 100 + at);
        for (const id of ann.sees) {
            d.github.accounts[`org-${id}`] = { id, type: 'Organization' };
            d.github.installations.set(id, { account: `org-${id}` });
            ann.organizations![`org-${id}`] = { role: id % 2 ? 'member' : 'admin' };
        }
        d.github.membershipMs = 60;
        expect((await d.walk('ann')).accounts.map(({ key }) => Number(key))).toEqual(
            ann.sees.filter(id => id % 2 === 0)
        );
        d.github.membershipMs = 3000;
        expect(await d.asked('/finish', d.back(await d.begin(), 'ann'))).toEqual({ problem: 'refused' });
        await Bun.sleep(50);
        expect(d.github.alive()).toEqual([]);
    });

    test('a check finds the new name of an account, and automations follow it', async () => {
        const d = await fixture(dialect);
        await d.chosen((await d.walk('ann')).state, '11');
        const [connection] = await d.list();
        await d.automate();
        d.github.accounts.initech = d.github.accounts.acme!;
        d.github.installations.set(11, { account: 'initech' });
        d.ok(await d.alice('POST', 'folders', { name: 'renamed', gitUrl: 'https://github.com/initech/app.git' }));
        const save = () =>
            d.alice('POST', 'automations', {
                document: d.document({
                    name: 'Try',
                    triggers: [{ type: 'event', connection: 'acme', on: 'opened' }],
                    where: { device: 'Laptop', folder: 'renamed' },
                }),
            });
        expect((await save()).status).toBe(400);
        const before = await d.revision();
        expect(d.ok(await d.api(d.people.alice.token, 'POST', `/${connection!.id}/check`)) as unknown).toEqual({
            ok: true,
        });
        // What people call it stays, since automations name it so.
        expect(await d.list()).toMatchObject([{ name: 'acme', account: 'initech' }]);
        expect(await d.revision()).toBeGreaterThan(before);
        expect((await save()).status).toBe(200);
    });

    test('an ID that GitHub did not list for this walk connects nothing', async () => {
        const d = await fixture(dialect);
        const mine = await d.walk('ann');
        const nothing = await d.walk('tom');
        for (const [state, account] of [
            [nothing.state, '11'],
            [mine.state, '12'],
            ['made-up', '11'],
        ] as const)
            expect(await d.chosen(state, account)).toEqual({ problem: 'expired' });
        expect(await d.bound()).toEqual([]);
        expect(await d.list()).toEqual([]);
    });

    test('a link carried to another browser ends in nothing, also with the account of the same person', async () => {
        const d = await fixture(dialect);
        // Dan is an administrator too, and sends the link of his own walk to Ann.
        const dan = await d.browser(d.people.dan.user.id);
        const carried = d.back(await d.begin(dan), 'ann');
        expect(await d.asked('/finish', carried)).toEqual({ problem: 'expired' });
        const other = await d.browser(d.user.id);
        const own = d.back(await d.begin(), 'ann');
        expect(await d.asked('/finish', own, other)).toEqual({ problem: 'expired' });
        // GitHub was not even asked.
        expect(d.github.calls).toEqual([]);

        const found = d.ok(await d.page<IntegrationSignInAccounts>('/finish', own));
        expect(await d.chosen(found.state, '11', other)).toEqual({ problem: 'expired' });
        // The way back works once.
        expect(await d.asked('/finish', own)).toEqual({ problem: 'expired' });
        expect(await d.list()).toEqual([]);
    });

    test('only an administrator of the Organization, in this page and up to the last step', async () => {
        const d = await fixture(dialect);
        const bob = await d.browser(d.people.bob.user.id);
        const begin = { service: 'github', organization: d.org.id };
        expect((await bob(`?service=github&organization=${d.org.id}`)).status).toBe(403);
        expect((await bob('/begin', begin)).status).toBe(403);
        expect((await d.page('/begin', begin, { 'x-clowdy-csrf': 'guess' })).status).toBe(403);
        expect((await d.page('/begin', begin, { 'x-clowdy-proof': 'guess' })).status).toBe(401);
        expect((await d.page('/begin', begin, { origin: 'https://evil.test' })).status).toBe(403);
        expect((await d.page('/begin', { ...begin, service: 'courier' })).status).toBe(404);
        const personal = await d.store.db.write(tx => d.store.ensurePersonalOrganization(tx, d.user.id));
        expect((await d.page('/begin', { ...begin, organization: personal })).status).toBe(400);

        const dan = await d.browser(d.people.dan.user.id);
        const found = await d.walk('ann', dan);
        await d.store.db.write(tx =>
            d.store.setMembership(tx, d.admin.principal, d.org.id, d.people.dan.user.id, 'member')
        );
        expect((await d.choose(found.state, '11', dan)).status).toBe(403);
        expect(await d.bound()).toEqual([]);
    });

    test('a walk ends after its time, and one with a wrong code or a silent GitHub is refused', async () => {
        const d = await fixture(dialect);
        const late = d.back(await d.begin(), 'ann');
        d.clock.now += SIGN_IN_LIFETIME_MS;
        expect(await d.asked('/finish', late)).toEqual({ problem: 'expired' });
        const wrong = d.back(await d.begin(), 'ann');
        expect(await d.asked('/finish', { ...wrong, code: 'guess' })).toEqual({ problem: 'refused' });
        // The code of one walk is no good for another.
        const [one, two] = [d.back(await d.begin(), 'ann'), d.back(await d.begin(), 'ann')];
        expect(await d.asked('/finish', { state: one.state, code: two.code })).toEqual({ problem: 'refused' });
        expect(d.github.alive()).toEqual([]);
    });

    test('the first of two Organizations keeps it, and the second does not hear which one has it', async () => {
        const d = await fixture(dialect);
        const other = await d.store.db.write(tx => d.store.createTeam(tx, d.admin.principal, 'Second', d.user.id));
        const [first, second] = [await d.walk('ann'), await d.walk('ann', d.page, other.id)];
        expect(second.accounts).toEqual([{ key: '11', name: 'acme' }]);
        expect(await d.chosen(first.state, '11')).toEqual({ name: 'acme' });
        expect(await d.chosen(second.state, '11')).toEqual({ problem: 'taken' });
        const again = await d.page<IntegrationSignInAccounts>(
            '/finish',
            d.back(await d.begin(d.page, other.id), 'ann')
        );
        expect(again.body.accounts).toEqual([{ key: '11', name: 'acme', taken: 'elsewhere' }]);
        expect(JSON.stringify(again.body)).not.toContain('Shared');
        expect(await d.list(other.id)).toEqual([]);
        expect(await d.bound()).toEqual([{ id: '11', team: d.org.id }] as never);
    });

    test('an installation that the operator gave keeps its grants, and for others it is taken', async () => {
        const d = await fixture(dialect);
        const gitHub = new BackendGitHub(d.store);
        const other = await d.store.db.write(tx => d.store.createTeam(tx, d.admin.principal, 'Second', d.user.id));
        const grant = {
            repository: 'acme/app',
            installationId: 11,
            repositoryId: 22,
            operations: ['clone', 'push'],
            revision: 0,
        };
        await d.store.db.write(async tx => {
            await gitHub.bindInstallation(tx, d.admin.principal, 11, d.org.id);
            await gitHub.put(tx, d.people.alice.principal, d.space.id, grant);
        });
        const grants = () => d.rows('SELECT repository FROM github_grants');
        expect((await d.walk('ann', d.page, other.id)).accounts).toEqual([
            { key: '11', name: 'acme', taken: 'elsewhere' },
        ]);
        const found = await d.walk('ann');
        expect(found.accounts).toEqual([{ key: '11', name: 'acme' }]);
        await d.chosen(found.state, '11');
        expect(await grants()).toEqual([{ repository: 'acme/app' }]);

        // Disconnecting ends all three.
        const [connection] = await d.list();
        d.ok(await d.api(d.people.alice.token, 'DELETE', `/${connection!.id}`));
        expect(await grants()).toEqual([]);
        expect(await d.bound()).toEqual([]);
        expect(await d.list()).toEqual([]);
        expect((await d.walk('ann', d.page, other.id)).accounts).toEqual([{ key: '11', name: 'acme' }]);

        // The operator gives it to another Organization: the first one does not hear of it any more.
        await d.chosen((await d.walk('ann')).state, '11');
        await d.automate();
        await d.deliver(pullRequestEvent('opened'));
        const before = await d.revision();
        await d.store.db.write(tx => gitHub.bindInstallation(tx, d.admin.principal, 11, other.id));
        expect(await d.list()).toEqual([]);
        expect(
            await d.rows(`SELECT "teamId" FROM audit_events WHERE action='integration.disconnected' ORDER BY at`)
        ).toEqual([{ teamId: d.org.id }, { teamId: d.org.id }]);
        expect(await d.revision()).toBeGreaterThan(before);
        expect(await d.rows('SELECT 1 FROM integration_events')).toEqual([]);
        expect(await d.bound()).toEqual([{ id: '11', team: other.id }] as never);
    });

    test('the check says what is wrong on the side of GitHub', async () => {
        const d = await fixture(dialect);
        await d.chosen((await d.walk('ann')).state, '11');
        const { id } = (await d.list())[0]!;
        const check = async () => d.ok(await d.api(d.people.alice.token, 'POST', `/${id}/check`));
        expect(await check()).toEqual({ ok: true });
        d.github.permissions = { metadata: 'read', pull_requests: 'write' };
        expect((await check()).message).toContain('lacks a permission');
        d.github.installations.set(11, { account: 'acme', isSuspended: true });
        expect((await check()).message).toContain('suspended');
        d.github.installations.delete(11);
        expect(await check()).toMatchObject({
            message: 'The Clowdy app is no longer installed there',
            words: { ru: 'Приложение Clowdy там больше не установлено' },
        });
    });

    test('a second account with a name that is used gets one of its own', async () => {
        const d = await fixture(dialect);
        await d.bind(12, d.org.id, 'Acme');
        expect(await d.chosen((await d.walk('ann')).state, '11')).toEqual({ name: 'GitHub acme' });
    });
});
