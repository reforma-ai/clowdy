import { afterAll, afterEach, expect, test } from 'bun:test';

import { closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test('legacy controller endpoints are retired and existing controller approvals confer no account trust', async () => {
    const f = await fixture();
    const second = await f.store.db.write(tx => f.store.issue(tx, f.client.principal));
    await f.store.db.write(async tx => {
        const id = await f.store.credentialId(tx, second.token);
        await tx.execute('INSERT INTO machine_controllers VALUES ($1,$2,$3,$4,$5,$6,$7,NULL,NULL)', [
            crypto.randomUUID(),
            f.machine.id,
            id!,
            f.user.id,
            'Legacy client',
            'darwin',
            Date.now(),
        ]);
    });
    expect((await f.remote(second.token, 'health')).status).toBe(403);
    expect(
        (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/controller-pairings`, 'POST', {
                headers: { 'content-type': 'application/json' },
                body: '{}',
            })
        ).status
    ).toBe(404);
    expect(
        (
            await f.call(second.token, '/v1/controller-pairings/redeem', 'POST', {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ code: 'AAAA-BBBB', name: 'Old', platform: 'darwin' }),
            })
        ).status
    ).toBe(404);
    expect((await f.remote(second.token, 'health')).status).toBe(403);
});
