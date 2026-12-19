import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

test('archiving blocks new task and folder writes while preserving reads and restoring cleanly', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-space-archive-'));
    const store = await BackendStore.openSqlite(directory);
    try {
        const local = (await store.db.write(async tx => store.bootstrap(tx)))!;
        const actor = local.client.principal;
        const space = await store.db.write(async tx => store.createSpace(tx, actor, local.team.id, 'Shared'));
        const machines = new BackendMachines(store);
        const tasks = new BackendTasks(store);
        const pairing = await store.db.write(async tx => machines.createPairing(tx, actor));
        const paired = await store.db.write(async tx =>
            machines.pair(tx, {
                code: pairing.code,
                machineKey: 'synthetic-machine',
                name: 'Synthetic',
                platform: 'linux',
                arch: 'arm64',
            })
        );
        const machineId = paired.machine.id;
        await store.db.write(async tx => machines.setSpaceGrant(tx, actor, machineId, space.id, true));
        const folder = await store.db.write(async tx =>
            tasks.createFolder(tx, actor, space.id, { name: 'Logical folder' })
        );
        expect(folder.name).toBe('Logical folder');
        const task = await store.db.write(async tx => tasks.create(tx, actor, space.id, { title: 'Work item' }));
        const worker = paired.credential.principal;
        await store.db.write(async tx => tasks.registerMachineChat(tx, worker, space.id, 'cht_native', {}, {}));
        await store.db.write(async tx =>
            tasks.recordLocalChat(tx, worker, space.id, task.key, { chatId: 'cht_native' }, { runStatus: 'running' })
        );
        await store.db.write(async tx => store.updateSpace(tx, actor, local.team.id, space.id, { archived: true }));
        await expect(
            store.db.write(async tx => tasks.createFolder(tx, actor, space.id, { name: 'Denied' }))
        ).rejects.toThrow();
        await expect(
            store.db.write(async tx => tasks.create(tx, actor, space.id, { title: 'Denied' }))
        ).rejects.toThrow();
        await expect(
            store.db.write(async tx => tasks.registerMachineChat(tx, worker, space.id, 'cht_archived', {}, {}))
        ).rejects.toThrow();
        await expect(
            store.db.write(async tx =>
                tasks.recordLocalChat(
                    tx,
                    worker,
                    space.id,
                    task.key,
                    { chatId: 'cht_native' },
                    { runStatus: 'succeeded' }
                )
            )
        ).rejects.toThrow();
        expect(await store.db.read(async tx => tasks.taskActivity(tx, actor, space.id, task.key))).toEqual([
            expect.objectContaining({ creatorUserId: local.user.id, runStatus: 'running' }),
        ]);
        await store.db.write(async tx => store.updateSpace(tx, actor, local.team.id, space.id, { archived: false }));
        expect(
            (await store.db.write(async tx => tasks.registerMachineChat(tx, worker, space.id, 'cht_restored', {}, {})))
                .id
        ).toBe('cht_restored');
        expect((await store.db.write(async tx => tasks.create(tx, actor, space.id, { title: 'Restored' }))).key).toBe(
            'SHA-2'
        );
    } finally {
        await store.close();
        rmSync(directory, { recursive: true, force: true });
    }
});
