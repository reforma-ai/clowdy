import { afterEach, describe, expect, it, vi } from 'vitest';

import { Backends } from './backendsStore';
import { CLOUD_IN, machine, mockBackends, mockDaemon, ok } from './testing';
import { followWorkPlace, keepRemoteAccessOff } from './workPlace';

const stops: (() => void)[] = [];
afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
});

describe('a computer that is off for work', () => {
    it('turns its own remote access off, and leaves the other devices alone', async () => {
        const machines = [
            machine({ id: 'machine_me', name: 'Mac', controllerRequired: true }),
            machine({ id: 'machine_other', name: 'Server', controllerRequired: true }),
        ];
        const bridge = mockBackends([CLOUD_IN], {
            'GET /v1/machines': () => ok(machines.map(item => ({ ...item }))),
            'GET /v1/teams': ok([]),
            'PATCH /v1/machines/machine_me': ({ body }) => {
                Object.assign(machines[0]!, body);
                return ok(machines[0]);
            },
        });
        const { transport } = mockDaemon({
            memberships: [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }],
            links: [{ projectId: 'prj', backendId: 'backend_cloud', spaceId: 'spc' }],
        });
        const store = new Backends();
        const started = store.start(bridge, undefined, transport);
        stops.push(started.stop, keepRemoteAccessOff(store));
        await started.loaded;
        await store.refresh();

        await vi.waitFor(() => expect(machines[0]!.controllerRequired).toBe(false));
        const changed = bridge.request.mock.calls.filter(([{ method }]) => method === 'PATCH');
        expect(changed.map(([{ path }]) => path)).toEqual(['/v1/machines/machine_me']);
        // Which machine it is stays known, what it is linked to does not count.
        expect(store.worker.memberships).toHaveLength(1);
        expect(store.worker.links).toEqual([]);
    });
});

describe('the daemon at the start of the app', () => {
    it.each([true, false])('takes the choice of the app once it answers (off: %s)', async cloudOnly => {
        vi.useFakeTimers();
        const command = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({ ok: true });
        stops.push(followWorkPlace({ cloudOnly, computer: { command } as never }));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(command).toHaveBeenCalledTimes(2);
        expect(command).toHaveBeenLastCalledWith({ type: 'settings.setLocalWork', enabled: !cloudOnly });
    });
});
