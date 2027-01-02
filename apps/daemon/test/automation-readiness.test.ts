import { afterAll, afterEach, expect, test } from 'bun:test';
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AUTOMATION_REASON_TEXT, automationDeviceReportSchema } from '@clowdy/protocol';

import { automationDeviceTools } from '../src/runs/automation-device-tools';
import { automationDevice, linkFolder, play, repository } from './automation-devices-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, git, tempDir, toolDeps, waitFor } from './helpers';

import type { AutomationDevice } from '@clowdy/protocol';
import type { AutomationDeviceFixture } from './automation-devices-fixture';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const SIGNED_IN = { status: 'signed-in', account: { method: 'subscription', label: 'ada@example.com' } };
const PRIVATE = /ada@example\.com|\/tmp\/|\/root|ghp_/;

const check = (device: AutomationDevice, id: string) => device.readiness.checks.find(entry => entry.id === id);
const ask = (d: AutomationDeviceFixture, spaceId: string | null = d.space.id, agents?: string[]) =>
    d.devices.readiness({ teamId: d.org.id, machineId: d.machineId, ...(spaceId && { spaceId }), agents });

test('a device with a signed-in agent, the clone and a push is ready, and names the kind of account and who opens pull requests', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN }, codex: { signIn: { status: 'signed-out' } } });
    await repository(d, 'https://github.com/acme/app.git', true);
    const before = [git(d.path, 'status', '--porcelain'), git(d.bare, 'for-each-ref'), git(d.path, 'for-each-ref')];

    const device = await ask(d);
    expect(device.readiness.checks.map(({ id, answer }) => [id, answer])).toEqual([
        ['organization', 'yes'],
        ['online', 'yes'],
        ['agents', 'yes'],
        ['project', 'yes'],
        ['git', 'yes'],
    ]);
    expect(device).toMatchObject({
        online: true,
        readiness: {
            ready: true,
            agents: [
                { id: 'claude', answer: 'yes', account: 'subscription' },
                { id: 'codex', answer: 'no', reason: 'agent_signed_out' },
            ],
            pullRequestAccounts: [{ host: 'github.com', login: 'acme-bot' }],
        },
    });
    expect(JSON.stringify(device)).not.toMatch(PRIVATE);
    expect([git(d.path, 'status', '--porcelain'), git(d.bare, 'for-each-ref'), git(d.path, 'for-each-ref')]).toEqual(
        before
    );
});

test('agents: a signed-out one, one that is not installed and one that does not say are told apart', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: { status: 'signed-out' } }, codex: { signIn: { status: 'unknown' } } });
    expect(check(await ask(d, null, ['claude']), 'agents')).toMatchObject({
        answer: 'no',
        reason: 'agent_signed_out',
        fixedBy: 'owner',
        subject: 'Agent claude',
    });
    expect(check(await ask(d, null, ['codex']), 'agents')).toMatchObject({ answer: 'unknown' });
    expect(check(await ask(d, null, ['grok']), 'agents')).toMatchObject({ answer: 'no', reason: 'agent_missing' });
    play(d, {});
    expect(check(await ask(d, null), 'agents')).toMatchObject({ answer: 'no', reason: 'no_agents' });
});

test('git: a server that refuses the push is a no, one that cannot be reached is unknown', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    const folderId = await repository(d, `${d.server.url}/acme/app.git`, false);
    const refused = await ask(d);
    expect(check(refused, 'project')).toMatchObject({ answer: 'no', reason: 'clone_denied', subject: 'app' });
    expect(check(refused, 'git')).toMatchObject({ answer: 'no', reason: 'push_denied', fixedBy: 'owner' });
    expect(refused.readiness.ready).toBe(false);

    await d.f.store.db.write(tx =>
        tx.execute('UPDATE space_folders SET "gitUrl"=$1 WHERE id=$2', ['http://127.0.0.1:9/acme/app.git', folderId])
    );
    const away = await ask(d);
    expect(check(away, 'project')).toMatchObject({ answer: 'unknown', reason: 'clone_unknown' });
    expect(check(away, 'git')).toMatchObject({ answer: 'unknown', reason: 'push_unknown' });

    // A clone that pushes still needs an account that opens pull requests.
    linkFolder(d, folderId);
    play(d, { claude: { signIn: SIGNED_IN } }, { state: 'not_signed_in' });
    await d.f.store.db.write(tx =>
        tx.execute('UPDATE space_folders SET "gitUrl"=$1 WHERE id=$2', ['https://github.com/acme/app.git', folderId])
    );
    expect(check(await ask(d), 'git')).toMatchObject({ answer: 'no', reason: 'pull_requests_signed_out' });
});

test('an offline device answers with what it said last and its age, and unknown where it never said', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    const live = await ask(d, null);
    expect(live.readiness.ready).toBe(true);
    await d.h.daemon.stop();
    await waitFor(async () => !(await ask(d, null)).online, 'the device to go away');

    const away = await ask(d, null);
    expect(away.readiness).toMatchObject({ ready: false, checkedAt: live.readiness.checkedAt });
    expect(check(away, 'online')).toMatchObject({ answer: 'no', reason: 'offline', fixedBy: 'owner' });
    expect(check(away, 'agents')).toMatchObject({ answer: 'yes' });
    expect(check(await ask(d, null, ['codex']), 'agents')).toMatchObject({ answer: 'unknown' });

    const never = await ask(d);
    expect(check(never, 'project')).toMatchObject({ answer: 'unknown', reason: 'not_checked' });
    expect(never.readiness.checkedAt).toBeUndefined();
});

test('only the folder of the automation counts for it, and every folder for the page of the device', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    await repository(d, 'https://github.com/acme/app.git', true);
    const reply = await d.f.call(d.f.client.token, `/v1/spaces/${d.space.id}/folders`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'locked', gitUrl: 'https://github.com/acme/locked.git' }),
    });
    const { id: lockedId } = (await reply.json()) as { id: string };
    await d.f.store.db.write(tx =>
        tx.execute('UPDATE space_folders SET "gitUrl"=$1 WHERE id=$2', [`${d.server.url}/acme/locked.git`, lockedId])
    );
    const of = (folder?: string) =>
        d.devices.readiness({
            teamId: d.org.id,
            machineId: d.machineId,
            spaceId: d.space.id,
            ...(folder !== undefined && { folder }),
        });

    const whole = await of();
    expect(whole.readiness.ready).toBe(false);
    expect(check(whole, 'project')).toMatchObject({ reason: 'clone_denied', subject: 'locked' });
    // An automation that names no folder works in the first one.
    for (const folder of ['', 'app']) expect((await of(folder)).readiness.ready).toBe(true);
    for (const folder of ['locked', lockedId])
        expect(check(await of(folder), 'git')).toMatchObject({ answer: 'no', reason: 'push_denied' });
    expect(check(await of('gone'), 'project')).toMatchObject({ answer: 'unknown', reason: 'not_checked' });

    // A start in the one goes on without the other.
    expect((await d.start()).chatId).toBeString();

    await d.h.daemon.stop();
    await waitFor(async () => !(await of()).online, 'the device to go away');
    expect(check(await of('app'), 'project')).toMatchObject({ answer: 'yes' });
    expect(check(await of('locked'), 'project')).toMatchObject({ answer: 'no' });
});

test('a device in another mode, or outside the Organization, is not asked and shows nothing it said before', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    await ask(d, null);
    let asked = 0;
    Object.assign(d.h.daemon.services.agents, {
        list: async () => {
            asked++;
            return [];
        },
    });
    const { store } = d.f;
    await store.db.write(tx =>
        store.resourceAccess.setAccess(tx, d.f.client.principal, d.org.id, 'machine', d.machineId, {
            mode: 'selected',
            userIds: [d.bob.user.id],
        })
    );
    const closed = await ask(d, null);
    expect(check(closed, 'organization')).toMatchObject({ answer: 'no', reason: 'not_open', fixedBy: 'admin' });
    expect(check(closed, 'agents')).toMatchObject({ answer: 'unknown', reason: 'not_checked' });
    expect(closed.readiness.agents).toEqual([]);

    await store.db.write(tx =>
        store.resourceAccess.removeAccess(tx, d.f.client.principal, d.org.id, 'machine', d.machineId)
    );
    expect(check(await ask(d, null), 'organization')).toMatchObject({ reason: 'not_in_organization' });
    expect(asked).toBe(0);
});

test('only an admin of the Organization lists the devices, and an agent does for the owner of its chat', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    const path = `/v1/organizations/${d.org.id}/automation-devices`;
    const listed = await d.f.call(d.f.client.token, path);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { devices: AutomationDevice[] }).devices).toMatchObject([
        { machineId: d.machineId, ownerName: expect.any(String), readiness: { ready: true } },
    ]);
    for (const token of [d.bob.credential.token, d.dan.credential.token, d.workerToken])
        expect((await d.f.call(token, path)).status).toBe(403);
    expect((await d.f.call(d.f.client.token, `${path}?machineId=other`)).status).toBe(404);
    // The ordinary way to a device never carries the check.
    const direct = await d.f.remote(d.f.client.token, 'automations/readiness', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: '{}',
    });
    expect(direct.status).toBe(403);

    const ofSpace = `/v1/spaces/${d.space.id}/automation-devices`;
    const named = (owner: string) => ({ headers: { 'x-clowdy-chat-owner': owner } });
    expect((await d.f.call(d.workerToken, ofSpace, 'GET', named(d.f.user.id))).status).toBe(200);
    expect((await d.f.call(d.workerToken, ofSpace)).status).toBe(200);
    // Carol is an administrator, and a device of somebody else cannot speak for her.
    await d.f.store.db.write(tx =>
        d.f.store.setMembership(tx, d.f.admin.principal, d.org.id, d.carol.user.id, 'admin')
    );
    expect((await d.f.call(d.carol.credential.token, path)).status).toBe(200);
    for (const owner of [d.carol.user.id, d.bob.user.id, d.dan.user.id, d.account])
        expect((await d.f.call(d.workerToken, ofSpace, 'GET', named(owner))).status).toBe(403);

    // The devices take a while to answer: who is no administrator any more by then gets nothing of it.
    const { agents } = d.h.daemon.services;
    const list = agents.list.bind(agents);
    agents.list = async () => {
        await d.f.store.db.write(tx =>
            tx.execute('UPDATE memberships SET role=\'member\' WHERE "userId"=$1 AND "teamId"=$2', [
                d.carol.user.id,
                d.org.id,
            ])
        );
        return list();
    };
    expect((await d.f.call(d.carol.credential.token, path)).status).toBe(403);
});

test('a Git host where no pull requests are opened is ready when the push works, with a note', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    await repository(d, 'https://git.example.com/acme/app.git');
    const device = await ask(d);
    expect(check(device, 'git')).toEqual({
        id: 'git',
        answer: 'yes',
        reason: 'pull_requests_unsupported',
        fixedBy: 'nobody',
        subject: 'app',
    });
    expect(device.readiness.ready).toBe(true);
    git(d.path, 'remote', 'set-url', 'origin', `${d.server.url}/acme/app.git`);
    expect(check(await ask(d), 'git')).toMatchObject({ answer: 'no', reason: 'push_denied' });
});

test('the check runs no hook of the device and no program an address names', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: SIGNED_IN } });
    const hooks = tempDir('hooks');
    const marks = tempDir('marks');
    for (const hook of ['pre-commit', 'post-commit', 'pre-push'])
        writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${join(marks, hook)}\n`, { mode: 0o755 });
    appendFileSync(
        d.personal.GIT_CONFIG_GLOBAL!,
        `[core]\n\thooksPath = ${hooks}\n[protocol "ext"]\n\tallow = always\n`
    );
    await repository(d, `ext::sh -c touch% ${join(marks, 'ext')}`, false);
    await ask(d);
    expect(readdirSync(marks)).toEqual([]);
});

test('clowdy automation devices says in words what is missing, and refuses in the chat of a member', async () => {
    const d = await automationDevice();
    play(d, { claude: { signIn: { status: 'signed-out' } } });
    const runIn = async (actor: 'owner' | 'member') => {
        const { chatId } = await d.worktree(d.actors[actor], `of-${actor}`);
        const run = { id: `run_${actor}`, projectId: d.projectId, chatId } as never;
        const [tool] = automationDeviceTools(toolDeps(d.h.daemon.services), run);
        return tool!.execute({}, new AbortController().signal);
    };
    expect(await runIn('owner')).toMatchObject({
        devices: [
            {
                id: d.machineId,
                ready: false,
                checks: expect.arrayContaining([
                    {
                        check: 'agents',
                        answer: 'no',
                        reason: `${AUTOMATION_REASON_TEXT.agent_signed_out}: Agent claude`,
                        fixedBy: 'the owner of the device',
                    },
                ]),
            },
        ],
    });
    await expect(runIn('member')).rejects.toThrow('Only an agent on your own device can list automation devices');

    // A non-admin on their own device gets the administrator refusal, and an outsider without Space access gets 404.
    const outsider = await d.f.call(d.dan.credential.token, `/v1/spaces/${d.space.id}/automation-devices`);
    expect(outsider.status).toBe(404);
    const hidden = await outsider.json();
    expect(hidden).toMatchObject({ error: 'not_found', message: 'Space not found' });
    // Nothing tells a Space of others from one that is not there.
    for (const path of ['automation-devices', 'automations'])
        for (const space of [d.space.id, 'missing']) {
            const answer = await d.f.call(d.dan.credential.token, `/v1/spaces/${space}/${path}`);
            expect([answer.status, await answer.json()]).toEqual([404, hidden]);
        }
    const memberDirect = await d.f.call(d.bob.credential.token, `/v1/spaces/${d.space.id}/automation-devices`);
    expect(memberDirect.status).toBe(403);
    expect(await memberDirect.json()).toMatchObject({
        error: 'forbidden',
        message: 'Only administrators of the Organization can list automation devices',
    });
});

test('a field of a report that nobody knows is dropped', () => {
    const report = {
        agents: { answer: 'yes', reason: 'ready', fixedBy: 'nobody' },
        git: { answer: 'yes', reason: 'ready', fixedBy: 'nobody' },
        agentList: [],
        pullRequestAccounts: [],
    };
    expect(automationDeviceReportSchema.parse({ ...report, token: 'x' })).toEqual(report as never);
});
