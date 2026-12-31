import { describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { TransportError } from '../daemon/transport';
import { DeviceToolsStore } from './DeviceToolsStore';
import { RootStore } from './RootStore';

import type { DeviceTools } from '@clowdy/protocol';

const memoryStorage = { getItem: () => null, setItem: () => undefined };

describe('DeviceToolsStore', () => {
    it('keeps the newest device answer when an older read arrives late', async () => {
        const transport = new FixtureTransport();
        const answers: Array<(tools: DeviceTools) => void> = [];
        vi.spyOn(transport, 'getDeviceTools').mockImplementation(() => new Promise(resolve => answers.push(resolve)));
        const store = new DeviceToolsStore(transport);
        const first = store.refresh();
        const second = store.refresh();
        answers[1]!({
            tools: [{ id: 'bun', name: 'Bun', programs: ['bun'], installed: true, version: '1.5.0', installGuide: '' }],
        });
        await second;
        answers[0]!({ tools: [] });
        await first;
        expect(store.tools?.map(tool => [tool.id, tool.installed, tool.version])).toEqual([['bun', true, '1.5.0']]);
    });

    it('keeps the catalog after a failed refresh and recovers on the next read', async () => {
        const transport = new FixtureTransport();
        const store = new DeviceToolsStore(transport);
        await store.refresh();
        const previous = store.tools;
        vi.spyOn(transport, 'getDeviceTools').mockRejectedValueOnce(new Error('offline'));
        await store.refresh();
        expect({ status: store.status, tools: store.tools }).toEqual({ status: 'failed', tools: previous });
        await store.refresh();
        expect(store.status).toBe('ready');
    });

    it('tells a device from before the tools from a failed read', async () => {
        const transport = new FixtureTransport();
        const store = new DeviceToolsStore(transport);
        const read = vi.spyOn(transport, 'getDeviceTools');
        read.mockRejectedValueOnce(new TransportError('No route /v1/tools', 404));
        await store.refresh();
        expect(store.status).toBe('unsupported');
        read.mockRejectedValueOnce(new TransportError('The machine is offline', 404));
        await store.refresh();
        expect(store.status).toBe('failed');
        await store.refresh();
        expect(store.status).toBe('ready');
    });

    it('persists ignore and stop ignoring on the selected device', async () => {
        const first = new DeviceToolsStore(new FixtureTransport());
        const other = new DeviceToolsStore(new FixtureTransport());
        await first.ignore('bun', true);
        await other.refresh();
        expect([
            first.tools?.find(tool => tool.id === 'bun')?.ignored,
            other.tools?.find(tool => tool.id === 'bun')?.ignored,
        ]).toEqual([true, undefined]);
        await first.ignore('bun', false);
        expect(first.tools?.find(tool => tool.id === 'bun')?.ignored).toBeUndefined();
    });

    it('refreshes the catalog on tool and Source control events, only after it was requested', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage });
        const store = root.toolsFor(root.transport);
        const read = vi.spyOn(store, 'refresh');
        root.handleEvent({ cursor: 1, at: 0, projectId: 'p-car', data: { type: 'tools.changed' } });
        await Promise.resolve();
        expect(read).not.toHaveBeenCalled();
        await store.refresh();
        read.mockClear();
        root.handleEvent({ cursor: 2, at: 0, projectId: 'p-car', data: { type: 'github.changed' } });
        root.handleEvent({ cursor: 3, at: 0, projectId: 'p-car', data: { type: 'tools.changed' } });
        await Promise.resolve();
        expect(read).toHaveBeenCalledTimes(1);
        root.dispose();
    });
});
