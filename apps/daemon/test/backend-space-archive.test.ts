import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

test('archiving blocks new task and folder writes while preserving reads and restoring cleanly', () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-space-archive-'));
    const store = new BackendStore(directory);
    try {
        const local = store.bootstrap()!;
        const actor = local.client.principal;
        const space = store.createSpace(actor, local.team.id, 'Shared');
        const machines = new BackendMachines(store);
        const tasks = new BackendTasks(store);
        const paired = machines.pair({
            code: machines.createPairing(actor).code,
            machineKey: 'synthetic-machine',
            name: 'Synthetic',
            platform: 'linux',
            arch: 'arm64',
        });
        const machineId = paired.machine.id;
        machines.setSpaceGrant(actor, machineId, space.id, true);
        const folder = tasks.createFolder(actor, space.id, { name: 'Logical folder' });
        expect(folder.name).toBe('Logical folder');
        const task = tasks.create(actor, space.id, { title: 'Work item' });
        const worker = paired.credential.principal;
        tasks.registerMachineChat(worker, space.id, 'cht_native', {}, {});
        tasks.recordLocalChat(worker, space.id, task.key, { chatId: 'cht_native' }, { runStatus: 'running' });

        store.updateSpace(actor, local.team.id, space.id, { archived: true });
        expect(() => tasks.createFolder(actor, space.id, { name: 'Denied' })).toThrow();
        expect(() => tasks.create(actor, space.id, { title: 'Denied' })).toThrow();
        expect(() => tasks.registerMachineChat(worker, space.id, 'cht_archived', {}, {})).toThrow();
        expect(() =>
            tasks.recordLocalChat(worker, space.id, task.key, { chatId: 'cht_native' }, { runStatus: 'succeeded' })
        ).toThrow();
        expect(tasks.taskActivity(actor, space.id, task.key)).toEqual([
            expect.objectContaining({ creatorUserId: local.user.id, runStatus: 'running' }),
        ]);

        store.updateSpace(actor, local.team.id, space.id, { archived: false });
        expect(tasks.registerMachineChat(worker, space.id, 'cht_restored', {}, {}).id).toBe('cht_restored');
        expect(tasks.create(actor, space.id, { title: 'Restored' }).key).toBe('SHA-2');
    } finally {
        store.close();
        rmSync(directory, { recursive: true, force: true });
    }
});
