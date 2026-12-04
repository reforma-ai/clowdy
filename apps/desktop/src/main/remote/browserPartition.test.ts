import { describe, expect, it } from 'vitest';

import { RemoteBrowserPartitions } from './browserPartition';

let fixtureNumber = 0;
function fixture() {
    const actions: string[] = [];
    const configs: unknown[] = [];
    const manager = new RemoteBrowserPartitions(name => {
        actions.push(`session:${name}`);
        return {
            async setProxy(config) {
                configs.push(config);
            },
            async closeAllConnections() {
                actions.push('connections closed');
            },
        };
    });
    const controller = new AbortController();
    const proxy = {
        port: 12345,
        disable: () => actions.push('disabled'),
        close: async () => {
            actions.push('proxy closed');
        },
    };
    const options = {
        environmentId: `env_${(++fixtureNumber).toString(16).padStart(16, '0')}`,
        peerIdentity: 'ssh:host-key-a',
        generation: 1,
        signal: controller.signal,
        proxy,
        fence: async () => {
            actions.push('fenced');
        },
    };
    return { manager, controller, proxy, options, configs, actions };
}

describe('remote browser partitions', () => {
    it('configures an isolated persistent session before reporting readiness', async () => {
        const f = fixture();
        const opened = f.manager.open(f.options);
        await opened.ready;
        expect(opened.partition).toMatch(/^persist:clowdy-remote-[a-f0-9]{64}$/);
        expect(opened.partition).not.toBe('persist:clowdy-browser');
        expect(f.configs).toEqual([
            {
                mode: 'fixed_servers',
                proxyRules: 'http=127.0.0.1:12345;https=127.0.0.1:12345',
                proxyBypassRules: '<-loopback>',
            },
        ]);
        await opened.dispose();
        expect(f.actions.slice(-4)).toEqual(['disabled', 'fenced', 'connections closed', 'proxy closed']);
    });

    it('disables the held proxy on disconnect and rejects stale reconnects', async () => {
        const f = fixture();
        const opened = f.manager.open(f.options);
        await opened.ready;
        f.controller.abort();
        expect(f.actions.at(-1)).toBe('disabled');
        expect(() => f.manager.open({ ...f.options, signal: new AbortController().signal, generation: 2 })).toThrow();
        await opened.dispose();
        expect(() => f.manager.open({ ...f.options, signal: new AbortController().signal })).toThrow();
        const next = f.manager.open({ ...f.options, signal: new AbortController().signal, generation: 2 });
        expect(next.partition).toBe(opened.partition);
        await next.ready;
        await next.dispose();
    });

    it('prevents another manager from reusing a held or stale environment', async () => {
        const f = fixture();
        const other = fixture();
        const first = f.manager.open(f.options);
        await first.ready;
        expect(() =>
            other.manager.open({ ...other.options, environmentId: f.options.environmentId, generation: 2 })
        ).toThrow();
        await first.dispose();
        expect(() => other.manager.open({ ...other.options, environmentId: f.options.environmentId })).toThrow();
        const next = other.manager.open({ ...other.options, environmentId: f.options.environmentId, generation: 2 });
        await next.ready;
        expect(next.partition).toBe(first.partition);
        await next.dispose();
    });

    it('keeps a failed fence and proxy bound until a retry succeeds', async () => {
        const f = fixture();
        let fail = true;
        const opened = f.manager.open({
            ...f.options,
            fence: async () => {
                if (fail) throw new Error('fence failed');
            },
        });
        await opened.ready;
        await expect(opened.dispose()).rejects.toThrow();
        expect(f.actions).not.toContain('proxy closed');
        expect(() => f.manager.open({ ...f.options, generation: 2 })).toThrow();
        fail = false;
        await opened.dispose();
        expect(f.actions.at(-1)).toBe('proxy closed');
    });

    it('keeps the proxy held when closing session connections fails', async () => {
        const actions: string[] = [];
        let fail = true;
        const manager = new RemoteBrowserPartitions(() => ({
            async setProxy() {},
            async closeAllConnections() {
                if (fail) throw new Error('close failed');
            },
        }));
        const options = {
            environmentId: 'env_closefailure0000',
            peerIdentity: 'peer',
            generation: 1,
            signal: new AbortController().signal,
            proxy: {
                port: 1234,
                disable: () => {},
                close: async () => {
                    actions.push('closed');
                },
            },
            fence: async () => {},
        };
        const opened = manager.open(options);
        await opened.ready;
        await expect(opened.dispose()).rejects.toThrow();
        expect(actions).toEqual([]);
        expect(() => manager.open({ ...options, generation: 2 })).toThrow();
        fail = false;
        await opened.dispose();
        expect(actions).toEqual(['closed']);
    });

    it('selects a different persistent partition when the authenticated peer identity changes', async () => {
        const f = fixture();
        const first = f.manager.open(f.options);
        await first.ready;
        await first.dispose();
        const next = f.manager.open({ ...f.options, generation: 2, peerIdentity: 'ssh:host-key-b' });
        await next.ready;
        expect(next.partition).not.toBe(first.partition);
        await next.dispose();
    });

    it('fails readiness and holds the proxy if disconnect occurs during configuration', async () => {
        let configured!: () => void;
        let started!: () => void;
        const starting = new Promise<void>(resolve => {
            started = resolve;
        });
        const configuration = new Promise<void>(resolve => {
            configured = resolve;
        });
        const actions: string[] = [];
        const controller = new AbortController();
        const manager = new RemoteBrowserPartitions(() => ({
            async setProxy() {
                started();
                await configuration;
            },
            async closeAllConnections() {
                actions.push('connections closed');
            },
        }));
        const opened = manager.open({
            environmentId: 'env_aaaaaaaaaaaaaaaa',
            peerIdentity: 'peer-a',
            generation: 1,
            signal: controller.signal,
            proxy: {
                port: 12345,
                disable: () => actions.push('disabled'),
                close: async () => {
                    actions.push('proxy closed');
                },
            },
            fence: async () => {
                actions.push('fenced');
            },
        });
        const readiness = opened.ready.catch(() => false);
        await starting;
        controller.abort();
        const disposing = opened.dispose();
        expect(actions).not.toContain('proxy closed');
        configured();
        expect(await readiness).toBe(false);
        await disposing;
        expect(actions.slice(-3)).toEqual(['fenced', 'connections closed', 'proxy closed']);
    });
});
