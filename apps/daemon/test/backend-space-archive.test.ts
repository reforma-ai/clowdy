import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendChats } from '../src/backend/chats';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

test('archiving blocks queued work while preserving delivered history, private boundaries and cancellation', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-space-archive-'));
    const store = new BackendStore(directory);
    try {
        const local = store.bootstrap()!;
        const actor = local.client.principal;
        const space = store.createSpace(actor, local.team.id, 'Shared');
        const machines = new BackendMachines(store);
        const tasks = new BackendTasks(store);
        const chats = new BackendChats(store, machines, tasks);
        const paired = machines.pair({
            code: machines.createPairing(actor).code,
            machineKey: 'synthetic-machine',
            name: 'Synthetic',
            platform: 'linux',
            arch: 'arm64',
        });
        const machineId = paired.machine.id;
        machines.hello(machineId, {
            type: 'hello',
            platform: 'linux',
            arch: 'arm64',
            capabilities: { version: 'test', ops: ['chat.create', 'chat.send', 'chat.cancel'] },
        });
        machines.setSpaceGrant(actor, machineId, space.id, true);
        const folder = chats.createFolder(actor, space.id, { name: 'Logical folder' });
        const first = chats.create(actor, space.id, {
            commandId: 'first',
            machineId,
            folderId: folder.id,
            text: 'Start',
            visibility: 'private',
        });
        const [dispatched] = machines.outgoing(machineId);
        machines.delivered(machineId, dispatched!.id);
        machines.ack(machineId, dispatched!.id, 'accepted');
        machines.result(machineId, { type: 'result', id: dispatched!.id, ok: true, result: {} });
        chats.reconcile();
        chats.send(actor, space.id, first.chat.id, { commandId: 'queued', text: 'Must not dispatch' });
        store.updateSpace(actor, local.team.id, space.id, { archived: true });
        expect(machines.outgoing(machineId)).toEqual([]);
        expect(() =>
            chats.send(actor, space.id, first.chat.id, { commandId: 'denied', text: 'No new work' })
        ).toThrow();
        expect(() => chats.createFolder(actor, space.id, { name: 'Denied' })).toThrow();
        chats.ingest(machineId, first.chat.id, { kind: 'status', runStatus: 'completed' });
        expect(chats.get(actor, space.id, first.chat.id).chat.runStatus).toBe('completed');
        const outsider = store.createUser(local.admin.principal, 'Other member');
        store.setMembership(local.admin.principal, local.team.id, outsider.user.id, 'member');
        expect(() => chats.get(outsider.credential.principal, space.id, first.chat.id)).toThrow();
        chats.cancel(actor, space.id, first.chat.id, { commandId: 'cancel' });
        expect(machines.outgoing(machineId).map(request => request.op)).toEqual(['chat.cancel']);
        store.updateSpace(actor, local.team.id, space.id, { archived: false });
        expect(chats.list(actor, space.id).map(chat => chat.id)).toEqual([first.chat.id]);
        expect(chats.send(actor, space.id, first.chat.id, { commandId: 'restored', text: 'New work' }).kind).toBe(
            'send'
        );
    } finally {
        store.close();
        rmSync(directory, { recursive: true, force: true });
    }
});
