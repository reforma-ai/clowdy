import { afterAll, afterEach, expect, test } from 'bun:test';

import { cloudAutomations } from './automation-cloud-fixture';
import { play } from './automation-devices-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs } from './helpers';
import { organizationDevice } from './organization-github-fixture';

import type { AutomationValidationIssue, AutomationWork } from '@clowdy/protocol';
import type { CloudAutomations } from './automation-cloud-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

/** The warnings of a result, by the check of a document and by the saved automation alike. */
async function warnings(c: CloudAutomations, result: AutomationWork['result'], folder?: string): Promise<string[]> {
    const more = {
        name: `${result} ${crypto.randomUUID()}`,
        work: { result },
        where: { device: 'Workspace', ...(folder && { folder }) },
    };
    const codes = (found: AutomationValidationIssue[]) =>
        found.filter(({ code }) => code !== 'merge_instruction').map(({ code }) => code);
    const checked = c.ok(
        await c.request<{ ok: boolean; warnings: AutomationValidationIssue[] }>(c.admin, 'POST', 'automations/check', {
            document: c.document(more),
        })
    );
    expect(checked.ok).toBe(true);
    const saved = codes((await c.create(more)).warnings);
    expect(codes(checked.warnings)).toEqual(saved);
    return saved;
}
const look = (c: CloudAutomations) =>
    c.devices.readiness({ teamId: c.org.id, machineId: c.machineId, spaceId: c.space.id });

test('a result that the device could not reach when it was asked is a warning, and the save goes through', async () => {
    const c = await cloudAutomations();
    const agents = { fake: { signIn: { status: 'signed-in' } } };
    // Nobody asked the device yet, so there is nothing to say.
    expect(await warnings(c, 'pull request')).toEqual([]);

    play(c, agents, { state: 'not_signed_in' });
    await look(c);
    for (const result of ['pull request', 'merge'] as const)
        expect(await warnings(c, result)).toEqual(['result_not_possible']);
    for (const result of ['nothing', 'commit', 'push'] as const) expect(await warnings(c, result)).toEqual([]);

    play(c, agents);
    await look(c);
    expect(await warnings(c, 'pull request')).toEqual([]);

    const made = await c.f.call(c.admin, `/v1/spaces/${c.space.id}/folders`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'notes' }),
    });
    expect(made.status).toBe(200);
    expect(await warnings(c, 'push', 'notes')).toEqual(['result_no_repository']);
}, 60_000);

test('with the connection of the Organization what it allows counts, and not the accounts of the device', async () => {
    const d = await organizationDevice({ operations: ['clone', 'fetch', 'push', 'create_pull_request'] });
    const c = await cloudAutomations({ on: d });
    play(d, { fake: { signIn: { status: 'signed-in' } } }, { state: 'not_signed_in' });
    await look(c);
    expect(await warnings(c, 'pull request')).toEqual([]);
    expect(await warnings(c, 'merge')).toEqual(['result_merge_not_allowed']);

    d.organization.covered.clear();
    await d.allow(['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request']);
    await look(c);
    expect(await warnings(c, 'push')).toEqual(['result_not_possible']);
}, 60_000);

test('a grant that was taken back is a warning at once, before the device is asked again', async () => {
    const d = await organizationDevice();
    const c = await cloudAutomations({ on: d });
    play(d, { fake: { signIn: { status: 'signed-in' } } }, { state: 'not_signed_in' });
    await look(c);
    expect(await warnings(c, 'merge')).toEqual([]);

    await d.allow(['clone', 'fetch', 'push']);
    expect(await warnings(c, 'pull request')).toEqual(['result_not_possible']);
    expect(await warnings(c, 'push')).toEqual([]);
    await d.allow([]);
    expect(await warnings(c, 'push')).toEqual(['result_not_possible']);
    expect(await warnings(c, 'commit')).toEqual([]);
}, 60_000);
