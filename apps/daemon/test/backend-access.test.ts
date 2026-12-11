import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendChats } from '../src/backend/chats';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendSettingsService } from '../src/backend/settings';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

import type { BackendPrincipal } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

/**
 * Two Organizations on one backend. Acme: Ada (administrator), Sam (member, Selected Spaces: Web) and Al (member, All Spaces),
 * with the Spaces Web and Ops. Globex: Gil (administrator) with Labs; Ada is also a plain member there. Sam owns a machine.
 */
function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-access-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    cleanup.push(() => store.close());
    const { admin } = store.bootstrap()!;
    const root = admin.principal;
    const person = (name: string) => store.createUser(root, name);
    const ada = person('Ada');
    const sam = person('Sam');
    const al = person('Al');
    const gil = person('Gil');
    const acme = store.createTeam(root, 'Acme', ada.user.id);
    const globex = store.createTeam(root, 'Globex', gil.user.id);
    const web = store.createSpace(ada.credential.principal, acme.id, 'Web');
    const ops = store.createSpace(ada.credential.principal, acme.id, 'Ops');
    const labs = store.createSpace(gil.credential.principal, globex.id, 'Labs');
    store.setMembership(root, acme.id, sam.user.id, { role: 'member', spaceAccess: 'selected', spaceIds: [web.id] });
    store.setMembership(root, acme.id, al.user.id, 'member');
    store.setMembership(root, globex.id, ada.user.id, 'member');
    const tasks = new BackendTasks(store);
    const machines = new BackendMachines(store);
    const chats = new BackendChats(store, machines, tasks);
    const pairing = machines.createPairing(root, sam.user.id);
    const machine = machines.pair({
        code: pairing.code,
        machineKey: 'sam-key',
        name: 'Sam laptop',
        platform: 'linux',
        arch: 'x64',
    });
    const worker = machine.credential.principal;
    const machineToken = machine.credential.token;
    const as = (person: { credential: { principal: BackendPrincipal } }) => person.credential.principal;
    return {
        directory,
        store,
        root,
        ada,
        sam,
        al,
        gil,
        acme,
        globex,
        web,
        ops,
        labs,
        tasks,
        machines,
        chats,
        worker,
        machineToken,
        as,
    };
}
const ids = (items: { id: string }[]) => items.map(item => item.id).sort();
const code = (work: () => unknown) => {
    try {
        work();
    } catch (error) {
        return (error as { code?: string }).code;
    }
    return 'ok';
};

test('All and Selected Spaces decide listing, reads and Space creation across two Organizations', () => {
    const { store, root, ada, sam, al, gil, acme, globex, web, ops, labs, tasks, as } = fixture();
    expect(ids(store.spaces(as(ada)))).toEqual(ids([web, ops, labs]));
    expect(ids(store.spaces(as(sam)))).toEqual([web.id]);
    expect(ids(store.spaces(as(al)))).toEqual(ids([web, ops]));
    expect(ids(store.spaces(as(gil)))).toEqual([labs.id]);
    expect(code(() => tasks.board(as(sam), ops.id))).toBe('forbidden');
    expect(code(() => tasks.board(as(gil), web.id))).toBe('forbidden');
    expect(code(() => store.space(as(sam), ops.id))).toBe('forbidden');
    // A later Space reaches All Spaces members at once and stays out of a Selected member's reach.
    const later = store.createSpace(as(ada), acme.id, 'Later');
    expect(store.spaces(as(al)).map(space => space.id)).toContain(later.id);
    expect(store.spaces(as(sam)).map(space => space.id)).not.toContain(later.id);
    // Only administrators of that Organization make shared Spaces; membership elsewhere confers nothing.
    expect(code(() => store.createSpace(as(al), acme.id, 'Nope'))).toBe('forbidden');
    expect(code(() => store.createSpace(as(ada), globex.id, 'Nope'))).toBe('forbidden');
    expect(code(() => store.createSpace(root, acme.id, 'Nope'))).toBe('forbidden');
    // IDs are random, so the listing order is not the creation order.
    expect(store.teams(as(ada)).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { ...acme, role: 'admin' },
        { ...globex, role: 'member' },
    ]);
    expect(store.memberships(root, acme.id).find(m => m.userId === sam.user.id)).toEqual({
        teamId: acme.id,
        userId: sam.user.id,
        role: 'member',
        spaceAccess: 'selected',
        spaceIds: [web.id],
    });
});

test("the people directory of an Organization follows the caller's Spaces; administrators see everyone", () => {
    const { store, root, ada, sam, al, gil, acme, ops, as } = fixture();
    const pat = store.createUser(root, 'Pat');
    store.setMembership(root, acme.id, pat.user.id, { role: 'member', spaceAccess: 'selected', spaceIds: [ops.id] });
    const names = (person: { credential: { principal: BackendPrincipal } }) =>
        store
            .users(as(person), acme.id)
            .map(user => user.name)
            .sort();
    expect(names(ada)).toEqual(['Ada', 'Al', 'Pat', 'Sam']);
    expect(names(al)).toEqual(['Ada', 'Al', 'Pat', 'Sam']);
    // Sam reaches Web only: Pat, who reaches Ops only, stays out of Sam's directory, and Sam out of Pat's.
    expect(names(sam)).toEqual(['Ada', 'Al', 'Sam']);
    expect(names(pat)).toEqual(['Ada', 'Al', 'Pat']);
    // A Selected member with no Space sees only themself; a disabled account leaves every directory.
    store.setMembership(as(ada), acme.id, sam.user.id, { role: 'member', spaceAccess: 'selected', spaceIds: [] });
    expect(names(sam)).toEqual(['Sam']);
    expect(names(ada)).toEqual(['Ada', 'Al', 'Pat', 'Sam']);
    store.setUserDisabled(root, pat.user.id, true);
    expect(names(ada)).toEqual(['Ada', 'Al', 'Sam']);
    // Another Organization's directory is closed to non-members; the server administrator lists every account.
    expect(code(() => store.users(as(gil), acme.id))).toBe('forbidden');
    expect(store.users(root).find(user => user.id === pat.user.id)).toEqual({
        id: pat.user.id,
        name: 'Pat',
        disabled: true,
    });
});

test('assignees and AI profiles follow exact Space access and keep historical attribution', () => {
    const { store, ada, sam, al, acme, web, ops, tasks, as } = fixture();
    const names = (spaceId: string) => tasks.assignees(as(ada), spaceId).map(item => item.name);
    expect(names(web.id)).toEqual(['Ada', 'Al', 'Sam']);
    expect(names(ops.id)).toEqual(['Ada', 'Al']);
    const task = tasks.create(as(ada), ops.id, { title: 'Deploy' });
    expect(code(() => tasks.update(as(ada), ops.id, task.id, { assigneeUserId: sam.user.id }))).toBe('invalid');
    tasks.update(as(ada), ops.id, task.id, { assigneeUserId: al.user.id });
    // Al narrows to Web: no longer eligible in Ops, yet the existing assignment stays and survives other edits.
    store.setMembership(as(ada), acme.id, al.user.id, { role: 'member', spaceAccess: 'selected', spaceIds: [web.id] });
    expect(names(ops.id)).toEqual(['Ada']);
    const edited = tasks.update(as(ada), ops.id, task.id, { title: 'Deploy now', assigneeUserId: al.user.id });
    expect(edited.assigneeUserId).toBe(al.user.id);
    expect(code(() => tasks.update(as(ada), ops.id, task.id, { assigneeUserId: null }))).toBe('ok');
    expect(code(() => tasks.update(as(ada), ops.id, task.id, { assigneeUserId: al.user.id }))).toBe('invalid');
    // Shared AI profiles: administrators manage, members read and assign.
    const profile = {
        id: 'ai_00000000-0000-0000-0000-000000000001',
        name: 'Writer',
        role: 'Marketing',
        instructions: 'Write',
    };
    expect(code(() => tasks.saveAiMember(as(sam), web.id, profile))).toBe('forbidden');
    tasks.saveAiMember(as(ada), web.id, profile);
    expect(tasks.aiMembers(as(sam), web.id).map(member => member.id)).toEqual([
        'ai_00000000-0000-0000-0000-000000000001',
    ]);
    const draft = tasks.create(as(sam), web.id, {
        title: 'Post',
        assigneeUserId: 'ai_00000000-0000-0000-0000-000000000001',
    });
    expect(draft.assigneeUserId).toBe('ai_00000000-0000-0000-0000-000000000001');
    // An edit that sends the whole task back, its current AI assignee included, keeps that assignee.
    tasks.update(as(sam), web.id, draft.id, {
        title: 'Post v2',
        assigneeUserId: 'ai_00000000-0000-0000-0000-000000000001',
    });
    expect(tasks.detail(as(ada), web.id, draft.id).task.assigneeUserId).toBe('ai_00000000-0000-0000-0000-000000000001');
});

test('an administrator reads no private chat of another person and settings follow the role', () => {
    const { store, ada, sam, web, chats, as, acme } = fixture();
    const machine = store.db.query('SELECT id FROM machines').get() as { id: string };
    const chat = (id: string, visibility: string) =>
        store.db.run(
            `INSERT INTO chats (id, spaceId, machineId, visibility, creatorUserId, title, workspace, state, createdAt, updatedAt)
            VALUES (?,?,?,?,?,'Chat','{"mode":"root"}','ready',0,0)`,
            [id, web.id, machine.id, visibility, sam.user.id]
        );
    chat('chat_private', 'private');
    chat('chat_team', 'team');
    expect(chats.list(as(ada), web.id).map(item => item.id)).toEqual(['chat_team']);
    expect(code(() => chats.get(as(ada), web.id, 'chat_private'))).toBe('not_found');
    expect(chats.get(as(sam), web.id, 'chat_private').chat.id).toBe('chat_private');
    const settings = new BackendSettingsService(store);
    expect(code(() => settings.put(as(sam), 'team', acme.id, { values: {}, revision: 0 }))).toBe('forbidden');
    expect(settings.put(as(ada), 'team', acme.id, { values: {}, revision: 0 }).revision).toBe(1);
    expect(settings.resolved(as(sam), web.id).canEditPolicy).toBe(false);
    expect(settings.resolved(as(ada), web.id).canEditPolicy).toBe(true);
});

test('narrowing access revokes at once: claims released, grants removed, revision moved, grants never widen', () => {
    const { store, ada, sam, acme, web, ops, tasks, machines, chats, worker, as } = fixture();
    const machineId = (worker as { machineId: string }).machineId;
    // A grant for a Space the owner does not reach is refused as unknown.
    expect(code(() => machines.setSpaceGrant(as(sam), machineId, ops.id, true))).toBe('not_found');
    machines.setSpaceGrant(as(sam), machineId, web.id, true);
    const task = tasks.create(as(sam), web.id, { title: 'Claimed' });
    store.db.run(
        `INSERT INTO chats (id, spaceId, machineId, visibility, creatorUserId, title, workspace, state, createdAt, updatedAt)
        VALUES ('chat_w',?,?,'team',?,'Chat','{"mode":"root"}','ready',0,0)`,
        [web.id, machineId, sam.user.id]
    );
    tasks.claim(worker, web.id, task.id, { chatId: 'chat_w' });
    const before = tasks.revision(as(ada), web.id).revision;
    store.setMembership(as(ada), acme.id, sam.user.id, { role: 'member', spaceAccess: 'selected', spaceIds: [ops.id] });
    expect(code(() => tasks.board(as(sam), web.id))).toBe('forbidden');
    expect(code(() => tasks.board(worker, web.id))).toBe('forbidden');
    expect(tasks.revision(as(ada), web.id).revision).toBeGreaterThan(before);
    expect(tasks.detail(as(ada), web.id, task.id).task.claim).toBeNull();
    expect(store.db.query('SELECT 1 FROM machine_grants WHERE spaceId=?').get(web.id)).toBeNull();
    // The machine's transcript of a chat in the lost Space is not taken any more.
    const seqBefore = (store.db.query("SELECT seq FROM chats WHERE id='chat_w'").get() as { seq: number }).seq;
    chats.ingest(machineId, 'chat_w', { kind: 'status', runStatus: 'running' } as never);
    expect(store.db.query("SELECT runStatus, seq FROM chats WHERE id='chat_w'").get()).toEqual({
        runStatus: null,
        seq: seqBefore,
    });
    // Access back: the old grant does not come back by itself.
    store.setMembership(as(ada), acme.id, sam.user.id, { role: 'member', spaceAccess: 'all' });
    expect(code(() => tasks.board(worker, web.id))).toBe('forbidden');
});

test('Organization administrators manage their own members only and the final administrator stays', () => {
    const { directory, store, root, ada, sam, al, gil, acme, globex, as } = fixture();
    expect(code(() => store.setMembership(as(ada), acme.id, gil.user.id, 'member'))).toBe('forbidden');
    expect(code(() => store.setMembership(as(ada), globex.id, ada.user.id, 'admin'))).toBe('forbidden');
    expect(code(() => store.setMembership(as(al), acme.id, sam.user.id, null))).toBe('forbidden');
    expect(code(() => store.memberships(as(al), acme.id))).toBe('forbidden');
    expect(code(() => store.setMembership(as(ada), acme.id, ada.user.id, 'member'))).toBe('conflict');
    expect(code(() => store.setMembership(root, acme.id, ada.user.id, null))).toBe('conflict');
    expect(code(() => store.setUserDisabled(root, ada.user.id, true))).toBe('conflict');
    expect(code(() => store.setMembership(as(ada), acme.id, sam.user.id, { role: 'member', spaceIds: [] }))).toBe(
        'invalid'
    );
    // Two administrators demote each other through separate connections: the write lock lets only the first pass.
    store.setMembership(as(ada), acme.id, al.user.id, 'admin');
    const other = new BackendStore(directory);
    cleanup.push(() => other.close());
    store.setMembership(as(ada), acme.id, ada.user.id, 'member');
    expect(code(() => other.setMembership(as(al), acme.id, al.user.id, 'member'))).toBe('conflict');
    expect(store.access.activeAdmins(acme.id)).toBe(1);
});

test('disabled accounts stop everywhere at once and come back; recovery rotates the credential; changes are audited', async () => {
    const { store, root, ada, sam, al, gil, acme, globex, web, tasks, machines, worker, machineToken, as } = fixture();
    store.setUserDisabled(root, al.user.id, true);
    expect(code(() => store.authenticate(al.credential.token))).toBe('unauthorized');
    expect(tasks.assignees(as(ada), web.id).map(item => item.name)).toEqual(['Ada', 'Sam']);
    expect(store.users(root).find(user => user.id === al.user.id)).toEqual({
        id: al.user.id,
        name: 'Al',
        disabled: true,
    });
    store.setUserDisabled(root, al.user.id, false);
    expect(store.authenticate(al.credential.token)).toEqual(as(al));
    // A disabled owner's machine stops too: its worker credential, its use by others and new pairing codes.
    store.setUserDisabled(root, sam.user.id, true);
    expect(code(() => store.authenticate(machineToken))).toBe('unauthorized');
    expect(code(() => machines.get(as(ada), (worker as { machineId: string }).machineId, false))).toBe('not_found');
    expect(code(() => machines.createPairing(root, sam.user.id))).toBe('forbidden');
    store.setUserDisabled(root, sam.user.id, false);
    expect(store.authenticate(machineToken)).toEqual(worker);
    const recovered = store.resetCredential(root, sam.user.id);
    expect(code(() => store.authenticate(sam.credential.token))).toBe('unauthorized');
    expect(store.authenticate(recovered.credential.token)).toEqual(as(sam));
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const get = (token: string, path: string) =>
        fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
        });
    const audit = await (await get(ada.credential.token, `audit?teamId=${acme.id}`)).json();
    expect(audit.events.map((event: { action: string }) => event.action)).toEqual([
        'organization.created',
        'membership.set',
        'space.created',
        'space.created',
        'membership.set',
        'membership.set',
        // Account events reach the administrators of the account's Organizations.
        'user.disabled',
        'user.enabled',
        'user.disabled',
        'user.enabled',
        'credential.reset',
    ]);
    expect(audit.events[4]).toMatchObject({
        actor: { kind: 'admin' },
        userId: sam.user.id,
        detail: { role: 'member', spaceAccess: 'selected', spaceIds: [web.id] },
    });
    expect((await get(al.credential.token, `audit?teamId=${acme.id}`)).status).toBe(403);
    expect((await get(ada.credential.token, 'audit')).status).toBe(403);
    // Ada belongs to Acme and Globex: Globex's administrator sees the reset, but not that Ada is also in Acme.
    store.resetCredential(root, ada.user.id);
    const globexEvents = store.auditEvents(as(gil), { teamId: globex.id }).events;
    expect(globexEvents.at(-1)).toMatchObject({
        action: 'credential.reset',
        userId: ada.user.id,
        detail: { teamIds: [globex.id] },
    });
    expect(JSON.stringify(globexEvents)).not.toContain(acme.id);
    const everything = store.auditEvents(root, {});
    expect(everything.events.map(event => event.action)).toContain('credential.reset');
    expect(JSON.stringify(everything)).not.toContain(recovered.credential.token);
});

test('pairing owner overrides and worker access cannot confer client authority', async () => {
    const { store, sam, ada, worker, machineToken, machines, as } = fixture();
    const pairing = machines.createPairing(as(sam), ada.user.id);
    const paired = machines.pair({
        code: pairing.code,
        machineKey: 'owner-check',
        name: 'Fixture',
        platform: 'linux',
        arch: 'x64',
    });
    expect(paired.machine.ownerUserId).toBe(sam.user.id);
    expect(code(() => machines.createPairing(worker, ada.user.id))).toBe('forbidden');
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/pairings`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${machineToken}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ ownerUserId: ada.user.id }),
    });
    expect(response.status).toBe(403);
    const memberResponse = await fetch(`http://127.0.0.1:${server.port}/v1/pairings`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${sam.credential.token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ ownerUserId: ada.user.id }),
    });
    expect(memberResponse.status).toBe(200);
    const memberPairing = await memberResponse.json();
    const memberMachine = machines.pair({
        code: memberPairing.code,
        machineKey: 'http-owner-check',
        name: 'Fixture',
        platform: 'linux',
        arch: 'x64',
    });
    expect(memberMachine.machine.ownerUserId).toBe(sam.user.id);
});
