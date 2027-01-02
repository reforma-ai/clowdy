import { afterEach, describe, expect, test } from 'bun:test';

import { isChatOfRun } from '../src/backend/automations/chatRun';
import { type AutomationStoreFixture, automationStore, DIALECTS, MINUTE } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';

afterEach(closeFixtures);

const every = (minutes: number) => ({ type: 'schedule' as const, every: { minutes } });
const refused = (code: string, status = expect.any(Number)) => ({
    status,
    body: expect.objectContaining({ error: code }),
});

for (const dialect of DIALECTS) {
    describe(dialect, () => {
        test('an admin saves versions and each is verified at once', async () => {
            const c = await automationStore(dialect);
            const first = await c.create();
            expect(first).toMatchObject({
                name: 'Upkeep',
                enabled: false,
                version: 1,
                verifiedVersion: 1,
                changes: [],
            });
            expect(first.place).toMatchObject({ machineId: c.laptop.id });
            const second = c.ok(
                await c.alice('PUT', `automations/${first.id}`, {
                    document: c.document({ flow: [{ script: 'work', run: 'echo more' }] }),
                    baseVersion: 1,
                })
            );
            expect(second).toMatchObject({ version: 2, verifiedVersion: 2 });
            expect(second.versions.map(({ version }: { version: number }) => version)).toEqual([2, 1]);
            // The same again makes no version.
            expect(
                c.ok(await c.alice('PUT', `automations/${first.id}`, { document: second.document, baseVersion: 2 }))
            ).toMatchObject({ version: 2 });
            expect(c.ok(await c.alice('GET', `automations/${first.id}/versions/1`)).document.flow[0].run).toBe(
                'echo done'
            );
            const { changes } = c.ok(await c.alice('GET', `automations/${first.id}/changes?from=1&to=2`));
            expect(changes).toHaveLength(1);
        });

        test('a save over a newer version is a conflict and changes nothing', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const save = (run: string) =>
                c.alice('PUT', `automations/${id}`, {
                    document: c.document({ flow: [{ script: 'work', run }] }),
                    baseVersion: 1,
                });
            expect((await save('echo one')).status).toBe(200);
            expect(await save('echo two')).toEqual({
                status: 409,
                body: expect.objectContaining({ error: 'conflict', reason: 'newer_version', currentVersion: 2 }),
            });
            expect(await c.get(id)).toMatchObject({ version: 2, document: { flow: [{ run: 'echo one' }] } });
        });

        test('two saves at the same time make one version', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const answers = await Promise.all(
                [1, 2, 3, 4].map(n =>
                    c.alice('PUT', `automations/${id}`, {
                        document: c.document({ flow: [{ script: 'work', run: `echo ${n}` }] }),
                        baseVersion: 1,
                    })
                )
            );
            expect(answers.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
            expect((await c.get(id)).version).toBe(2);
        });

        test('a name belongs to one automation of a Space, whatever its case, until that one is deleted', async () => {
            const c = await automationStore(dialect);
            const first = await c.create();
            const taken = await c.alice('POST', 'automations', { document: c.document({ name: ' UPKEEP ' }) });
            expect(taken.body).toMatchObject({ reason: 'name_taken' });
            const other = await c.create({ name: 'Other' });
            const renamed = await c.alice('PUT', `automations/${other.id}`, { document: c.document(), baseVersion: 1 });
            expect(renamed.body).toMatchObject({ reason: 'name_taken' });
            const inOtherSpace = await c.request(c.people.alice.token, 'POST', `${c.other.id}/automations`, {
                document: c.document(),
            });
            expect(inOtherSpace.status).toBe(200);
            expect((await c.alice('DELETE', `automations/${first.id}`)).status).toBe(200);
            expect((await c.create()).version).toBe(1);
        });

        test('a change by an agent stops the schedule until an admin confirms it', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create({ triggers: [every(5)] });
            expect((await c.enable(id)).nextRunAt).toBe(c.clock.now + 5 * MINUTE);

            const saved = c.ok(
                await c.agent('PUT', `automations/${id}`, {
                    document: c.document({ triggers: [every(5)], flow: [{ script: 'work', run: 'echo agent' }] }),
                    baseVersion: 1,
                })
            );
            expect(saved).toMatchObject({
                version: 2,
                verifiedVersion: 1,
                problem: 'not_verified',
                nextRunAt: null,
                enabled: true,
                updatedBy: { kind: 'agent', chatId: 'cht_agent' },
            });
            expect(saved.changes).toHaveLength(1);
            await c.pass(20 * MINUTE);
            expect(await c.runs()).toEqual([]);
            expect((await c.alice('POST', `automations/${id}/runs`, {})).body).toMatchObject({
                reason: 'not_verified',
            });
            expect((await c.agent('POST', `automations/${id}/verify`, { version: 2 })).status).toBe(403);
            expect((await c.bob('POST', `automations/${id}/verify`, { version: 2 })).status).toBe(403);
            expect((await c.alice('POST', `automations/${id}/verify`, { version: 1 })).body).toMatchObject({
                reason: 'newer_version',
            });

            const confirmed = c.ok(await c.alice('POST', `automations/${id}/verify`, { version: 2 }));
            expect(confirmed).toMatchObject({ verifiedVersion: 2, nextRunAt: c.clock.now + 5 * MINUTE });
            expect(confirmed.versions[0].verifiedBy).toMatchObject({ userId: c.user.id });
            await c.pass(5 * MINUTE);
            expect(await c.runs()).toHaveLength(1);
        });

        test('putting back makes a new version that an admin stands behind', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            await c.agent('PUT', `automations/${id}`, {
                document: c.document({ flow: [{ script: 'work', run: 'rm -rf .' }] }),
                baseVersion: 1,
            });
            const back = c.ok(await c.alice('PUT', `automations/${id}`, { fromVersion: 1, baseVersion: 2 }));
            expect(back).toMatchObject({ version: 3, verifiedVersion: 3, document: { flow: [{ run: 'echo done' }] } });
            expect(back.versions[0]).toMatchObject({ fromVersion: 1 });
            // An agent that puts an old version back has changed it like any other way.
            expect(c.ok(await c.agent('PUT', `automations/${id}`, { fromVersion: 2, baseVersion: 3 }))).toMatchObject({
                version: 4,
                verifiedVersion: 3,
            });
        });

        test('an agent makes an automation that is not verified and cannot be turned on', async () => {
            const c = await automationStore(dialect);
            const made = c.ok(await c.agent('POST', 'automations', { document: c.document() }));
            expect(made).toMatchObject({ version: 1, verifiedVersion: null, problem: 'not_verified' });
            for (const who of [c.agent, c.alice])
                expect((await who('PUT', `automations/${made.id}/enabled`, { enabled: true })).body).toMatchObject({
                    reason: 'not_verified',
                });
            // A save by an agent that changes nothing confirms nothing, and one by an admin does.
            const same = { document: made.document, baseVersion: 1 };
            expect(c.ok(await c.agent('PUT', `automations/${made.id}`, same)).verifiedVersion).toBeNull();
            expect(c.ok(await c.alice('PUT', `automations/${made.id}`, same))).toMatchObject({
                version: 1,
                verifiedVersion: 1,
            });
        });

        test('an agent deletes only what was never verified', async () => {
            const c = await automationStore(dialect);
            const verified = await c.create();
            expect((await c.agent('DELETE', `automations/${verified.id}`)).status).toBe(403);
            await c.agent('PUT', `automations/${verified.id}`, {
                document: c.document({ description: 'Changed' }),
                baseVersion: 1,
            });
            expect((await c.agent('DELETE', `automations/${verified.id}`)).status).toBe(403);
            const own = c.ok(await c.agent('POST', 'automations', { document: c.document({ name: 'Own' }) }));
            expect((await c.agent('DELETE', `automations/${own.id}`)).status).toBe(200);
            expect((await c.agent('GET', `automations/${own.id}`)).status).toBe(404);
        });

        test('members read and start, and only admins change', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            for (const path of ['automations', 'automations/revision', `automations/${id}`, 'automation-runs'])
                expect((await c.bob('GET', path)).status).toBe(200);
            const run = c.ok(await c.bob('POST', `automations/${id}/runs`, {}));
            expect(run.trigger.by).toMatchObject({ kind: 'person', userId: c.people.bob.user.id });
            expect((await c.bob('POST', `automation-runs/${run.id}/cancel`, {})).status).toBe(200);
            expect((await c.bob('POST', `automation-runs/${run.id}/again`, {})).status).toBe(200);
            await expectNoChange(c, id, c.bob, 403);
            expect((await c.dan('PUT', `automations/${id}/enabled`, { enabled: true })).status).toBe(200);
        });

        test('somebody without access does not learn that anything is there', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const run = await c.startRun(id);
            for (const path of [
                'automations',
                'automations/revision',
                `automations/${id}`,
                `automation-runs/${run.id}`,
            ])
                expect((await c.carol('GET', path)).status).toBe(404);
            for (const path of ['cancel', 'again', 'retry'])
                expect((await c.carol('POST', `automation-runs/${run.id}/${path}`, {})).status).toBe(404);
            await expectNoChange(c, id, c.carol, 404);
            // Nor through another Space that one may use.
            const elsewhere = (path: string) => c.request(c.people.alice.token, 'GET', `${c.other.id}/${path}`);
            expect((await elsewhere(`automations/${id}`)).status).toBe(404);
            expect((await elsewhere(`automations/${id}/versions`)).status).toBe(404);
            expect((await elsewhere(`automation-runs/${run.id}`)).status).toBe(404);
            expect(
                (await c.request(c.people.alice.token, 'POST', `${c.other.id}/automation-runs/${run.id}/cancel`, {}))
                    .status
            ).toBe(404);
        });

        test('an agent has the rights of an admin only on the own device of that admin', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const service = (
                await c.rows<{ userId: string }>('SELECT "userId" FROM memberships WHERE "teamId"=$1', [c.org.id])
            )
                .map(({ userId }) => userId)
                .find(userId => ![c.user.id, c.people.bob.user.id, c.people.dan.user.id].includes(userId))!;
            const chat = { 'x-clowdy-chat': 'cht_agent' };
            const agents = {
                'no chat': c.as(c.laptop.token),
                'a member on the device of an admin': c.as(c.laptop.token, {
                    ...chat,
                    'x-clowdy-chat-owner': c.people.bob.user.id,
                }),
                'another admin on the device of an admin': c.as(c.laptop.token, {
                    ...chat,
                    'x-clowdy-chat-owner': c.people.dan.user.id,
                }),
                'the account of automations': c.as(c.laptop.token, { ...chat, 'x-clowdy-chat-owner': service }),
                'a member on their own device': c.as(c.bobs.token, chat),
                'an admin named by the device of a member': c.as(c.bobs.token, {
                    ...chat,
                    'x-clowdy-chat-owner': c.user.id,
                }),
            };
            for (const agent of Object.values(agents)) await expectNoChange(c, id, agent);
            // One without access to the Space reads nothing through the device either.
            const outsider = c.as(c.laptop.token, { ...chat, 'x-clowdy-chat-owner': c.people.carol.user.id });
            for (const path of ['automations', `automations/${id}`, 'automation-runs'])
                expect((await outsider('GET', path)).status).not.toBe(200);
            const account = agents['the account of automations'];
            expect((await account('GET', 'automations')).status).toBe(200);
            expect((await account('POST', `automations/${id}/runs`, {})).status).toBe(403);
        });

        test('a document that names nothing real is refused with every problem', async () => {
            const c = await automationStore(dialect);
            const answer = await c.alice('POST', 'automations', {
                document: c.document({ where: { device: 'Nowhere', folder: 'nothing' } }),
            });
            expect(answer.body).toMatchObject({ reason: 'document_invalid' });
            expect(answer.body.problems.map(({ path }: { path: string }) => path).sort()).toEqual([
                'where.device',
                'where.folder',
            ]);
            // A device that is there and not open is refused like one that is not.
            expect(
                (await c.alice('POST', 'automations', { document: c.document({ where: { device: 'Bob host' } }) }))
                    .status
            ).not.toBe(200);
            expect(
                (await c.alice('POST', 'automations', { document: c.document({ where: undefined }) })).status
            ).not.toBe(200);
            const access = (mode: 'members' | 'all') =>
                c.store.db.write(tx =>
                    c.store.resourceAccess.setAccess(tx, c.people.alice.principal, c.org.id, 'machine', c.laptop.id, {
                        mode,
                    })
                );
            await access('members');
            const closed = await c.alice('POST', 'automations', { document: c.document() });
            expect(closed.body.problems).toEqual([
                expect.objectContaining({
                    path: 'where.device',
                    message: expect.stringContaining('not open to automations'),
                }),
            ]);
            await access('all');
            expect(await c.rows('SELECT id FROM automations')).toEqual([]);
            const check = c.ok(
                await c.alice('POST', 'automations/check', { document: c.document({ where: { device: 'Nowhere' } }) })
            );
            expect(check).toMatchObject({ ok: false, problems: [{ path: 'where.device' }] });
        });

        test('a renamed device breaks nothing, and one that is closed stops the automation', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create({ triggers: [every(5)] });
            await c.enable(id);
            await c.store.db.write(tx =>
                tx.execute('UPDATE machines SET name=$1 WHERE id=$2', ['Workstation', c.laptop.id])
            );
            expect(await c.get(id)).toMatchObject({
                version: 1,
                document: { where: { device: 'Workstation' } },
                place: { machineId: c.laptop.id },
            });
            await c.store.db.write(tx =>
                tx.execute('DELETE FROM organization_resource_access WHERE "resourceId"=$1', [c.laptop.id])
            );
            expect(await c.get(id)).toMatchObject({ problem: 'device_missing', nextRunAt: null });
            await c.pass(6 * MINUTE);
            expect(await c.runs()).toEqual([]);
            expect((await c.alice('POST', `automations/${id}/runs`, {})).body).toMatchObject({
                reason: 'place_missing',
            });
            await c.enable(id, false);
            expect((await c.alice('PUT', `automations/${id}/enabled`, { enabled: true })).body).toMatchObject({
                reason: 'place_missing',
            });
        });

        test('a folder that is gone stops the automation', async () => {
            const c = await automationStore(dialect);
            const folder = c.ok(await c.alice('POST', 'folders', { name: 'web' }));
            const { id } = await c.create({ where: { device: 'Laptop', folder: 'web' } });
            await c.store.db.write(tx => tx.execute('DELETE FROM space_folders WHERE id=$1', [folder.id]));
            expect(await c.get(id)).toMatchObject({
                problem: 'folder_missing',
                document: { where: { folder: 'web' } },
            });
            expect((await c.alice('POST', `automations/${id}/runs`, {})).body.reason).toBe('place_missing');
        });

        test('the same request sent twice makes one automation and one run, and each answer is for who asked', async () => {
            const c = await automationStore(dialect);
            const body = { document: c.document(), idempotencyKey: 'key-create' };
            const [first, second] = [
                await c.alice('POST', 'automations', body),
                await c.alice('POST', 'automations', body),
            ];
            expect(second).toEqual(first);
            const run = { idempotencyKey: 'key-run' };
            const path = `automations/${first.body.id}/runs`;
            expect((await c.alice('POST', path, run)).body.id).toBe((await c.alice('POST', path, run)).body.id);
            expect(await c.runs()).toHaveLength(1);
            await c.store.db.write(tx =>
                c.store.setMembership(tx, c.people.admin.principal, c.org.id, c.user.id, 'member')
            );
            // A stored answer is no way around a right that is gone.
            expect((await c.alice('POST', 'automations', body)).status).toBe(403);
        });

        test('deleting stops the schedule at once and keeps the history readable', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create({ triggers: [every(5)] });
            await c.enable(id);
            await c.pass(5 * MINUTE);
            const [run] = await c.runs();
            await c.alice('DELETE', `automations/${id}`);
            expect(await c.rows('SELECT * FROM automation_schedules')).toEqual([]);
            await c.pass(30 * MINUTE);
            const after = await c.runs();
            expect(after).toHaveLength(1);
            expect(after[0]).toMatchObject({
                id: run!.id,
                state: 'failed',
                failure: 'automation_changed',
                automation: { id, deleted: true },
            });
            expect((await c.alice('GET', `automation-runs/${run!.id}`)).status).toBe(200);
            expect((await c.alice('GET', `automations/${id}/versions/1`)).status).toBe(200);
            expect((await c.alice('POST', `automation-runs/${run!.id}/again`, {})).status).toBe(404);
            expect((await c.alice('PUT', `automations/${id}/enabled`, { enabled: true })).status).toBe(404);
        });

        test('the numbers a client compares grow with every change', async () => {
            const c = await automationStore(dialect);
            const read = async () => c.ok(await c.bob('GET', 'automations/revision'));
            expect(await read()).toEqual({
                automations: 0,
                runs: 0,
                waitingRuns: 0,
                notVerified: 0,
                now: expect.any(Number),
            });
            const { id } = await c.create();
            const made = await read();
            expect(made.automations).toBeGreaterThan(0);
            await c.agent('PUT', `automations/${id}`, { document: c.document({ description: 'New' }), baseVersion: 1 });
            const changed = await read();
            expect(changed.automations).toBeGreaterThan(made.automations);
            expect(changed.notVerified).toBe(1);
            await c.alice('POST', `automations/${id}/verify`, { version: 2 });
            await c.startRun(id);
            expect((await read()).runs).toBeGreaterThan(changed.runs);
        });

        test('a chat is one of a run while that goes on or once it was reported, and not when the automation is removed', async () => {
            const c = await automationStore(dialect);
            const { id } = await c.create();
            const { id: runId } = await c.startRun(id);
            const is = (chatId: string, more: { runId?: string; machineId?: string } = {}) =>
                c.store.db.read(tx =>
                    isChatOfRun(tx, { machineId: c.laptop.id, spaceId: c.space.id, chatId, ...more })
                );
            // The device has not been sent it yet.
            expect(await is('cht_new', { runId })).toBe(false);
            await c.take(runId);
            expect(await is('cht_new')).toBe(false);
            expect(await is('cht_new', { runId })).toBe(true);
            expect(await is('cht_new', { runId, machineId: c.bobs.id })).toBe(false);

            expect(await c.report(runId, { chatIds: ['cht_work'], state: 'succeeded' })).toBe(true);
            expect(await is('cht_work')).toBe(true);
            expect(await is('cht_work', { machineId: c.bobs.id })).toBe(false);
            expect(await is('cht_new', { runId })).toBe(false);

            c.ok(await c.alice('DELETE', `automations/${id}`));
            expect(await is('cht_work')).toBe(false);
        });
    });
}

/** Everything that changes an automation is refused, and it stays as it is. */
async function expectNoChange(
    c: AutomationStoreFixture,
    id: string,
    who: AutomationStoreFixture['alice'],
    status = 403
) {
    const before = await c.get(id);
    const answers = [
        await who('POST', 'automations', { document: c.document({ name: 'Another' }) }),
        await who('POST', 'automations/check', { document: c.document() }),
        await who('PUT', `automations/${id}`, { document: c.document({ description: 'x' }), baseVersion: 1 }),
        await who('PUT', `automations/${id}/enabled`, { enabled: true }),
        await who('POST', `automations/${id}/verify`, { version: 1 }),
        await who('DELETE', `automations/${id}`),
    ];
    for (const answer of answers) expect(answer).toEqual(refused(status === 404 ? 'not_found' : 'forbidden', status));
    expect(await c.get(id)).toEqual(before);
    expect(await c.rows('SELECT id FROM automations')).toHaveLength(1);
}
