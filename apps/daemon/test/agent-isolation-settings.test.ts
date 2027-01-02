import { afterAll, expect, test } from 'bun:test';

import { cleanTempDirs, startHarness } from './helpers';

afterAll(cleanTempDirs);

test('a device starts with agent isolation off and exposes its settings', async () => {
    const h = await startHarness();
    try {
        const response = await h.fetch('/v1/agent-isolation');
        expect({ status: response.status, settings: await response.json() }).toMatchObject({
            status: 200,
            settings: {
                policy: { enabled: false, paths: [], network: 'clowdy', modelPorts: [] },
                support: { available: expect.any(Boolean) },
            },
        });
    } finally {
        await h.stop();
    }
});

test('the device saves a normalized grant and rejects a root grant without replacing the policy', async () => {
    const h = await startHarness();
    try {
        const change = {
            enabled: false,
            paths: [{ path: '/work/reference/', access: 'read' }],
            network: 'local-models',
            modelPorts: [11434],
        };
        const save = (paths: typeof change.paths) =>
            h.fetch('/v1/agent-isolation', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ ...change, paths }),
            });

        const accepted = await save(change.paths);
        const refused = await save([{ path: '/', access: 'write' }]);
        const settings = await (await h.fetch('/v1/agent-isolation')).json();
        expect({ saved: accepted.status, invalid: refused.ok, settings }).toMatchObject({
            saved: 200,
            invalid: false,
            settings: { policy: { ...change, paths: [{ path: '/work/reference', access: 'read' }] } },
        });
    } finally {
        await h.stop();
    }
});
