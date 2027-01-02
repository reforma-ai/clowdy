import { afterAll, afterEach, expect, test } from 'bun:test';

import { cloudAutomations } from './automation-cloud-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs } from './helpers';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

test('a run by hand works on the device as the account and its copy is in Cloud', async () => {
    const c = await cloudAutomations();
    const automation = await c.create();
    expect(automation).toMatchObject({
        enabled: false,
        version: 1,
        verifiedVersion: 1,
        place: { machineId: c.machineId },
    });
    const { id } = await c.start(automation.id);
    const run = await c.until(id, 'succeeded');
    expect(run).toMatchObject({
        automation: { id: automation.id, name: 'Upkeep', version: 1 },
        trigger: { type: 'manual', by: { kind: 'person' } },
        stepsTotal: 1,
        stepsDone: 1,
        steps: [{ stepId: 'work', kind: 'script', state: 'succeeded', exitCode: 0 }],
        device: { machineId: c.machineId, online: true },
    });
});
