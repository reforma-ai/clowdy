import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinRoles } from '@clowdy/protocol';

import { closeWorkerStore, workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { rolesOfOrganization } from '../src/backend/organizationRoles';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { DeviceRoles } from '../src/backend/worker/roles';
import { refreshSpaceSettings } from '../src/backend/worker/settings';
import { getDelegationSnapshot, readDelegation, writeDelegation } from '../src/db/appSettings';
import { getChat } from '../src/db/chats';
import { getProject } from '../src/db/projects';
import { projectRoles, roleCatalog, roleSnapshot } from '../src/runs/roles';
import { cleanTempDirs, GateEngine, startHarness, waitFor } from './helpers';

import type { Chat, DelegationRoleProfile, OrganizationRoles } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

const writer: DelegationRoleProfile = {
    id: 'writer',
    label: 'Writer',
    description: 'Write the docs',
    instructions: 'SECRET-WORDS keep it short',
    deny: { categories: ['git'] },
};
const withRoles = (...roles: DelegationRoleProfile[]) => [
    ...builtinRoles().filter(({ id }) => !roles.some(role => role.id === id)),
    ...roles,
];

/** A daemon of its own beside a backend of its own, with a team Space. `connect` is what the daemon does when its worker is connected. */
async function setup() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-roles-'));
    const store = await BackendStore.openSqlite(directory);
    const { client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const personal = await store.db.write(tx => store.ensurePersonalOrganization(tx, user.id));
    const server = startBackend(store);
    const url = `http://127.0.0.1:${server.port}`;
    const engine = new GateEngine();
    const h = await startHarness({}, { engines: new Map([['fake', engine]]) });
    let isStopped = false;
    const stop = async () => {
        if (!isStopped) await server.stop(true);
        isStopped = true;
    };
    cleanup.push(
        () => rmSync(directory, { recursive: true, force: true }),
        () => store.close(),
        stop,
        () => h.stop()
    );
    const call = async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${client.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return (await response.json()) as T;
    };
    const space = async (teamId: string, name: string) =>
        (await store.db.write(tx => store.createSpace(tx, client.principal, teamId, name))).id;
    const pair = async (given?: string) => {
        const code = given ?? (await call<{ code: string }>('POST', 'pairings', {})).code;
        const paired = await h.fetch('/v1/backend-worker/pair', {
            method: 'POST',
            body: JSON.stringify({ url, code }),
            headers: { 'content-type': 'application/json' },
        });
        expect(paired.status).toBe(200);
    };
    const link = (spaceId: string) => workerStoreFor(h.config.dataDir).link(h.personal.id, store.backendId, spaceId);
    const source = { store: h.store, config: h.config };
    return {
        h,
        engine,
        store,
        team,
        personal,
        space,
        pair,
        link,
        stop,
        call,
        source,
        client,
        roleIds: () => projectRoles(source, h.personal.id).map(({ id }) => id),
        connect: () =>
            new DeviceRoles(h.store, workerStoreFor(h.config.dataDir), h.config.dataDir).connected(store.backendId),
        list: (teamId: string) => call<OrganizationRoles>('GET', `organizations/${teamId}/roles`),
        save: (teamId: string, roles: DelegationRoleProfile[], revision = 0) =>
            call('PUT', `organizations/${teamId}/roles`, { roles, revision }),
    };
}

test('the daemon moves its roles when it connects, keeps them here, and uses the list of the Organization', async () => {
    const d = await setup();
    const local = { profiles: [writer], review: [{ kind: 'model' as const, engine: 'codex', model: 'gpt-x' }] };
    writeDelegation(d.h.store.db, { ...local, reduceUsageAt: 60 });
    await d.pair();
    await waitFor(async () => (await d.list(d.personal)).revision === 1, 'the roles of the device to arrive');
    const moved = (await d.list(d.personal)).roles;
    expect(moved.find(({ id }) => id === 'writer')).toEqual(writer);
    // The model choice older versions kept beside the roles goes with its role. Limits stay here.
    expect(moved.find(({ id }) => id === 'review')?.models).toEqual(local.review);
    expect(JSON.stringify(moved)).not.toContain('reduceUsageAt');
    expect(readDelegation(d.h.store.db)).toEqual({ ...local, reduceUsageAt: 60 });

    d.link(await d.space(d.personal, 'Mine'));
    await d.save(d.personal, withRoles({ ...writer, id: 'editor' }), 1);
    await refreshSpaceSettings(d.h.config.dataDir, d.h.personal.id);
    expect(d.roleIds()).toContain('editor');
    expect(d.roleIds()).not.toContain('writer');
});

test('a device that was cut off in the middle of the move sends it again and changes nothing twice', async () => {
    const d = await setup();
    writeDelegation(d.h.store.db, { profiles: [writer] });
    await d.pair();
    await waitFor(async () => (await d.list(d.personal)).revision === 1, 'the move');
    // A new daemon process remembers nothing, and an administrator removed the role meanwhile.
    await d.save(d.personal, builtinRoles(), 1);
    await d.connect();
    await d.connect();
    expect(await d.list(d.personal)).toMatchObject({ revision: 2, roles: builtinRoles() });
});

test('a Space of a team uses its roles, and one that is only on the device uses those of the device', async () => {
    const d = await setup();
    writeDelegation(d.h.store.db, { profiles: [writer] });
    expect(d.roleIds()).toContain('writer');
    await d.pair();
    d.link(await d.space(d.team.id, 'Team'));
    // Nothing was received for this Space yet.
    expect(d.roleIds()).toContain('writer');
    await d.save(d.team.id, withRoles({ ...writer, id: 'security', label: 'Security' }));
    await d.connect();
    expect(d.roleIds()).toContain('security');
    expect(d.roleIds()).not.toContain('writer');
    expect(roleCatalog(d.source, d.h.personal.id).at(-1)).toEqual({
        id: 'security',
        label: 'Security',
        description: 'Write the docs',
    });
});

test('a device without Cloud works on with the list it received last, also after a restart', async () => {
    const d = await setup();
    await d.pair();
    d.link(await d.space(d.team.id, 'Team'));
    await d.save(d.team.id, withRoles(writer));
    await d.connect();
    await d.stop();
    await refreshSpaceSettings(d.h.config.dataDir, d.h.personal.id);
    expect(d.roleIds()).toContain('writer');
    closeWorkerStore(d.h.config.dataDir);
    expect(d.roleIds()).toContain('writer');
});

test('with a Cloud that knows no roles, or a Personal organization without them, the device keeps its own', async () => {
    const d = await setup();
    writeDelegation(d.h.store.db, { profiles: [writer] });
    await d.pair();
    const spaceId = await d.space(d.team.id, 'Team');
    d.link(spaceId);
    const worker = workerStoreFor(d.h.config.dataDir);
    const answer = (roles?: unknown) =>
        worker.cacheResponse(d.store.backendId, spaceId, '', `/v1/spaces/${spaceId}/settings/resolved`, {
            values: {},
            sources: {},
            ...(roles !== undefined && { roles }),
        });
    answer();
    expect(d.roleIds()).toContain('writer');
    answer({ teamId: 'p', roles: builtinRoles(), revision: 0, personal: true });
    expect(d.roleIds()).toContain('writer');
    // A team that nobody edited has the built-in roles.
    answer({ teamId: 't', roles: builtinRoles(), revision: 0 });
    expect(d.roleIds()).not.toContain('writer');
});

test('a refused move is logged without a word of the roles', async () => {
    const d = await setup();
    await d.pair();
    const wide = Array.from({ length: 99 }, (_, index) => ({ ...writer, id: `role-${index}` }));
    // With the built-in roles these are too many for one list.
    writeDelegation(d.h.store.db, { profiles: wide });
    await d.store.db.write(tx => tx.execute("DELETE FROM scoped_settings WHERE scope='organization-roles'", []));
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        await d.connect();
        expect(warn.mock.calls.flat().join(' ')).toContain('were not moved');
        expect(warn.mock.calls.flat().join(' ')).not.toContain('SECRET-WORDS');
    } finally {
        warn.mockRestore();
    }
    expect(readDelegation(d.h.store.db).profiles).toHaveLength(99);
});

test('a thread starts with a role added a moment ago, and keeps it when the role changes', async () => {
    const d = await setup();
    await d.pair();
    d.link(await d.space(d.team.id, 'Team'));
    await d.connect();
    const projectId = d.h.personal.id;
    const { chat } = (await d.h.okAsync('chat.create', { projectId })) as { chat: Chat };
    d.h.ok('chat.send', { chatId: chat.id, text: 'Lead' });
    await waitFor(() => d.engine.isStarted('Lead'), 'the lead to start');
    const lead = d.h.run(getChat(d.h.store.db, chat.id)!.orchestratorRunId!);
    // Since its turn began.
    await d.save(d.team.id, withRoles(writer));
    const { threads } = d.h.daemon.services;
    const thread = await threads.spawn(lead, { prompt: 'Write it', role: 'writer' });
    const snapshot = { id: 'writer', instructions: writer.instructions, deny: { categories: ['git'] } };
    expect(getChat(d.h.store.db, thread.threadId)?.delegationRole).toEqual({ id: 'writer', label: 'Writer' });
    expect(getDelegationSnapshot(d.h.store.db, thread.threadId)).toEqual(snapshot);

    await d.save(d.team.id, builtinRoles(), 1);
    await refreshSpaceSettings(d.h.config.dataDir, projectId);
    expect(getDelegationSnapshot(d.h.store.db, thread.threadId)).toEqual(snapshot);
    await expect(threads.spawn(lead, { prompt: 'Again', role: 'writer' })).rejects.toThrow('Unknown delegation role');
});

test('what a role is denied on a device stays denied there, whatever its Organization says', async () => {
    const d = await setup();
    const review = {
        ...builtinRoles().find(({ id }) => id === 'review')!,
        instructions: 'READ ONLY',
        deny: { categories: ['git' as const], claude: ['shell' as const] },
        contextPolicy: { mcpServers: false as const },
    };
    writeDelegation(d.h.store.db, { profiles: [review] });
    await d.pair();
    d.link(await d.space(d.team.id, 'Team'));
    const theirs = { ...review, instructions: 'Name the line', deny: { categories: ['tasks' as const] } };
    await d.save(d.team.id, withRoles({ ...theirs, contextPolicy: undefined }));
    await d.connect();
    const role = projectRoles(d.source, d.h.personal.id).find(({ id }) => id === 'review')!;
    expect(roleSnapshot(role)).toEqual({
        id: 'review',
        instructions: 'Name the line',
        deny: { categories: ['git', 'tasks'], claude: ['shell'] },
        contextPolicy: { mcpServers: false },
    });
});

test('a new credential for the same device keeps the roles received before, while Cloud is away', async () => {
    const d = await setup();
    await d.pair();
    d.link(await d.space(d.team.id, 'Team'));
    await d.save(d.team.id, withRoles(writer));
    await d.connect();
    await d.stop();
    const worker = workerStoreFor(d.h.config.dataDir);
    const membership = worker.membership(d.store.backendId)!;
    worker.saveMembership({ ...membership, token: 'replaced' });
    expect(d.roleIds()).toContain('writer');
    worker.saveMembership({ ...membership, machineId: 'another' });
    expect(d.roleIds()).not.toContain('writer');
});

test('a role asked by name waits for the first list of its Organization instead of running without its limits', async () => {
    const d = await setup();
    writeDelegation(d.h.store.db, { profiles: [{ ...writer, deny: undefined }] });
    await d.pair();
    await d.save(d.team.id, withRoles(writer));
    const projectId = d.h.personal.id;
    const { chat } = (await d.h.okAsync('chat.create', { projectId })) as { chat: Chat };
    d.h.ok('chat.send', { chatId: chat.id, text: 'Lead' });
    await waitFor(() => d.engine.isStarted('Lead'), 'the lead to start');
    const lead = d.h.run(getChat(d.h.store.db, chat.id)!.orchestratorRunId!);
    d.link(await d.space(d.team.id, 'Team'));
    const { threads } = d.h.daemon.services;
    const project = getProject(d.h.store.db, projectId)!;
    expect(() => threads.resolveSelection(lead, project, { role: 'writer' })).toThrow('have not arrived');
    // Nobody named a role, so there is nothing to get wrong.
    expect(threads.resolveSelection(lead, project, {}).delegationRole.id).toBe('default');
    await refreshSpaceSettings(d.h.config.dataDir, projectId);
    expect(threads.resolveSelection(lead, project, { role: 'writer' }).profile?.deny).toEqual({ categories: ['git'] });
});

test('a device whose roles were moved for one person does not move them for the next owner', async () => {
    const d = await setup();
    writeDelegation(d.h.store.db, { profiles: [writer] });
    await d.pair();
    await waitFor(async () => (await d.list(d.personal)).revision === 1, 'the roles to arrive');
    await d.connect();
    const worker = workerStoreFor(d.h.config.dataDir);
    const machines = new BackendMachines(d.store);
    const { bob, organization } = await d.store.db.write(async tx => {
        const { principal } = d.client;
        await machines.revoke(tx, principal, worker.membership(d.store.backendId)!.machineId);
        const admin = { backendId: d.store.backendId, kind: 'admin' as const };
        const made = await d.store.createUser(tx, admin, 'Bob');
        return { bob: made, organization: await d.store.ensurePersonalOrganization(tx, made.user.id) };
    });
    worker.removeMembership(d.store.backendId);
    const { code } = await d.store.db.write(tx =>
        machines.createPairing(tx, bob.credential.principal as typeof d.client.principal)
    );
    await d.pair(code);
    await d.connect();
    const theirs = await d.store.db.read(tx => rolesOfOrganization(tx, organization));
    expect(theirs).toMatchObject({ revision: 0, roles: builtinRoles() });
});
