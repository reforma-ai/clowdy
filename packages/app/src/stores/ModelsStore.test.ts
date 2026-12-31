// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { RootStoreProvider, useAgentModels } from './hooks';
import { type AgentModelList, ModelsStore } from './ModelsStore';
import { RootStore } from './RootStore';

import type { AgentModels } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { KeyValueStorage } from './storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const answer = (...ids: string[]): AgentModels => ({ state: 'ok', models: ids.map(id => ({ id, name: id })) });

/** A transport whose model reads the test releases by hand, in the order they were asked. */
function slowTransport() {
    const asked: { agentId: string; release: (answer: AgentModels) => void; fail: (error: Error) => void }[] = [];
    const transport = {
        getAgentModels: (agentId: string) =>
            new Promise<AgentModels>((resolve, reject) => {
                asked.push({ agentId, release: resolve, fail: reject });
            }),
    } as unknown as Transport;

    return { transport, asked };
}

/** Tells whether a promise has ended, without waiting for it. */
async function ended(promise: Promise<unknown>): Promise<boolean> {
    let done = false;

    void promise.then(() => {
        done = true;
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    return done;
}

describe('ModelsStore', () => {
    it('does not keep refreshing a list opened only by provider settings', async () => {
        const getAgentModels = vi.fn(async () => answer('model'));
        const store = new ModelsStore({ getAgentModels } as unknown as Transport);
        const list = store.of('custom');
        await list.checkCapabilities(true);
        await store.reloadOpened();
        expect(getAgentModels).toHaveBeenCalledTimes(1);
        await list.load();
        await store.reloadOpened();
        expect(getAgentModels).toHaveBeenCalledTimes(2);
    });

    it('does not replace an ongoing custom probe with a routine refresh', async () => {
        const { transport, asked } = slowTransport();
        const store = new ModelsStore(transport);
        const list = store.of('custom');
        const probe = list.reload(true);
        const refresh = store.reloadOpened();
        expect(asked).toHaveLength(1);
        asked[0].release(answer('model'));
        await Promise.all([probe, refresh]);
        expect(list.models?.models.map(model => model.id)).toEqual(['model']);
    });

    it('lets a custom probe replace a routine read already in flight', async () => {
        const { transport, asked } = slowTransport();
        const list = new ModelsStore(transport).of('custom');
        const normal = list.load();
        const probe = list.reload(true);
        expect(asked).toHaveLength(2);
        asked[1].release(answer('model'));
        asked[0].release({ state: 'unavailable', models: [] });
        await Promise.all([normal, probe]);
        expect(list.models?.models.map(model => model.id)).toEqual(['model']);
    });

    it('reads the list of an agent once, however many ask', async () => {
        const reads: string[] = [];
        const store = new ModelsStore({
            getAgentModels: async (agentId: string) => {
                reads.push(agentId);

                return answer('opus');
            },
        } as unknown as Transport);
        const list = store.of('claude');

        expect(list.status).toBe('idle');
        await Promise.all([list.load(), list.load()]);
        await list.load();

        expect(reads).toEqual(['claude']);
        expect(list.status).toBe('ready');
        expect(list.models?.models.map(model => model.id)).toEqual(['opus']);
        expect(store.of('claude')).toBe(list);
    });

    it('lets a second caller wait for the read that is already under way, instead of ending before the list is there', async () => {
        const { transport, asked } = slowTransport();
        const list = new ModelsStore(transport).of('claude');
        const first = list.load();
        const second = list.load();

        expect(asked).toHaveLength(1);
        expect(await ended(second)).toBe(false);

        asked[0].release(answer('opus'));
        await second;

        expect(list.models?.models.map(model => model.id)).toEqual(['opus']);
        await first;
    });

    it('keeps an answer that says the agent cannot list its models, and tries again after a failed request', async () => {
        let fail = true;
        const store = new ModelsStore({
            getAgentModels: async () => {
                if (fail) throw new Error('The daemon is away');

                return { state: 'unavailable', models: [], detail: 'Not installed' };
            },
        } as unknown as Transport);
        const list = store.of('grok');

        await list.load();
        expect(list).toMatchObject({ status: 'failed', error: 'The daemon is away' });

        fail = false;
        await list.load();

        expect(list.status).toBe('ready');
        expect(list.models).toMatchObject({ state: 'unavailable', detail: 'Not installed' });
    });

    it('reads a list again when asked after an answer that gave no models, and leaves one that has models alone', async () => {
        const answers: AgentModels[] = [
            { state: 'unavailable', models: [], detail: 'Not installed' },
            { state: 'error', models: [], detail: 'Grok Build is not signed in' },
            answer('opus'),
        ];
        const getAgentModels = vi.fn(async () => answers.shift()!);
        const list = new ModelsStore({ getAgentModels } as unknown as Transport).of('grok');

        await list.load();
        expect(list.models).toMatchObject({ state: 'unavailable', detail: 'Not installed' });

        await list.load();
        expect(list.models).toMatchObject({ state: 'error', detail: 'Grok Build is not signed in' });

        await list.load();
        expect(list).toMatchObject({ status: 'ready', models: { state: 'ok' } });

        await Promise.all([list.load(), list.load()]);
        expect(getAgentModels).toHaveBeenCalledTimes(3);
    });

    it('never reads twice at once when several ask after a read that gave no models, and reads nothing on its own', async () => {
        const { transport, asked } = slowTransport();
        const list = new ModelsStore(transport).of('grok');
        const first = list.load();

        asked[0].release({ state: 'unavailable', models: [], detail: 'Not installed' });
        await first;

        const second = list.load();
        const third = list.load();

        expect(asked).toHaveLength(2);
        expect(await ended(third)).toBe(false);

        asked[1].release(answer('opus'));
        await Promise.all([second, third]);

        expect(list.models?.models.map(model => model.id)).toEqual(['opus']);

        // Nobody asked again, so nothing was read again: a retry is a question, never a loop.
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(asked).toHaveLength(2);
    });

    it('says what a rejection that is not an Error says', async () => {
        const list = new ModelsStore({
            getAgentModels: async () => Promise.reject('offline'),
        } as unknown as Transport).of('codex');

        await list.load();

        expect(list).toMatchObject({ status: 'failed', error: 'offline' });
    });

    it('shows the list it had while a newer one is on its way, and the newest request wins', async () => {
        const { transport, asked } = slowTransport();
        const list = new ModelsStore(transport).of('codex');
        const first = list.load();

        asked[0].release(answer('old'));
        await first;

        const slow = list.reload();
        const fast = list.reload();

        expect(list.status).toBe('loading');
        expect(list.models?.models[0].id).toBe('old');

        asked[2].release(answer('new'));
        await fast;
        asked[1].release(answer('stale'));
        await slow;

        expect(list.status).toBe('ready');
        expect(list.models?.models[0].id).toBe('new');
    });

    it('ends a replaced reload only when the newest one has, so nobody is released by an answer that no longer counts', async () => {
        const { transport, asked } = slowTransport();
        const list = new ModelsStore(transport).of('codex');
        const slow = list.reload();
        const fast = list.reload();

        asked[0].release(answer('stale'));

        expect(await ended(slow)).toBe(false);
        expect(list.status).toBe('loading');
        expect(list.models).toBeUndefined();

        asked[1].release(answer('new'));
        await Promise.all([slow, fast]);

        expect(list.models?.models[0].id).toBe('new');
    });

    it('ignores a replaced request that fails, and a replaced one that succeeds after the newest failed', async () => {
        const { transport, asked } = slowTransport();
        const list = new ModelsStore(transport).of('codex');
        const first = list.reload();
        const second = list.reload();

        asked[1].release(answer('new'));
        await second;
        asked[0].fail(new Error('late failure'));
        await first;

        expect(list).toMatchObject({ status: 'ready', error: '' });
        expect(list.models?.models[0].id).toBe('new');

        const third = list.reload();
        const fourth = list.reload();

        asked[3].fail(new Error('newest failed'));
        await fourth;
        asked[2].release(answer('older'));
        await third;

        expect(list).toMatchObject({ status: 'failed', error: 'newest failed' });
        expect(list.models?.models[0].id).toBe('new');
    });

    it('reloads only the lists that were opened, once each, and the newest answer wins when one was still loading', async () => {
        const { transport, asked } = slowTransport();
        const store = new ModelsStore(transport);
        const claude = store.of('claude');

        store.of('codex');

        const opening = claude.load();
        const reloading = store.reloadOpened();

        expect(asked.map(read => read.agentId)).toEqual(['claude', 'claude']);

        asked[1].release(answer('after the change'));
        asked[0].release(answer('before the change'));
        await Promise.all([opening, reloading]);

        expect(claude.models?.models[0].id).toBe('after the change');
        expect(store.of('codex').status).toBe('idle');
    });

    it('persists cached models in storage, hydrates immediately, and refreshes stale lists in the background without dropping rows on failure', async () => {
        const backing = new Map<string, string>();
        const storage: KeyValueStorage = {
            getItem: key => backing.get(key) ?? null,
            setItem: (key, value) => backing.set(key, value),
        };
        let time = 1_000;
        let phase = 0;
        const getAgentModels = vi.fn(async () => {
            phase++;
            if (phase === 1) return { state: 'ok' as const, models: [{ id: 'opus', name: 'Opus' }] };
            if (phase === 2) return { state: 'error' as const, models: [], detail: 'The model probe timed out' };
            if (phase === 3) throw new Error('still offline');
            return { state: 'ok' as const, models: [{ id: 'sonnet', name: 'Sonnet' }], fetchedAt: time };
        });
        const transport = { getAgentModels } as unknown as Transport;

        const firstStore = new ModelsStore(transport, {
            storage,
            scopeKey: 'local',
            now: () => time,
            freshMs: 60_000,
            retryMs: 20_000,
        });
        await firstStore.of('claude').load();
        expect(firstStore.of('claude').models?.models.map(m => m.id)).toEqual(['opus']);
        expect(firstStore.of('claude').models?.fetchedAt).toBe(1_000);

        // A new window hydrates immediately from storage and verifies in the background; a transient failure keeps the cached list ready.
        const secondStore = new ModelsStore(transport, {
            storage,
            scopeKey: 'local',
            now: () => time,
            freshMs: 60_000,
            retryMs: 20_000,
        });
        const hydrated = secondStore.of('claude');
        expect(hydrated.models?.models.map(m => m.id)).toEqual(['opus']);
        await hydrated.load();
        expect(hydrated.status).toBe('ready');
        expect(hydrated.models?.models.map(m => m.id)).toEqual(['opus']);
        expect(getAgentModels).toHaveBeenCalledTimes(2);

        // Within retryMs backoff after failure, repeated loads do not hammer the transport.
        time += 10_000;
        await hydrated.load();
        expect(getAgentModels).toHaveBeenCalledTimes(2);

        // Past retryMs, load retries and backs off again on failure; then past another retryMs succeeds and updates storage.
        time += 15_000;
        await hydrated.load();
        expect(getAgentModels).toHaveBeenCalledTimes(3);

        time += 25_000;
        await hydrated.load();
        expect(getAgentModels).toHaveBeenCalledTimes(4);
        expect(hydrated.models?.models.map(m => m.id)).toEqual(['sonnet']);

        const thirdStore = new ModelsStore(transport, { storage, scopeKey: 'local', now: () => time, freshMs: 60_000 });
        expect(thirdStore.of('claude').models?.models.map(m => m.id)).toEqual(['sonnet']);
    });
});

describe('the models the root store reloads', () => {
    const stores: RootStore[] = [];

    afterEach(() => {
        stores.splice(0).forEach(root => root.dispose());
    });

    function make(getAgentModels: Transport['getAgentModels'], getAgents?: Transport['getAgents']) {
        const base = new FixtureTransport();
        const root = new RootStore(overrideTransport(base, { getAgentModels, ...(getAgents && { getAgents }) }), {
            storage: { getItem: () => null, setItem: () => undefined },
        });

        stores.push(root);

        return root;
    }

    it('skips model reloads on usage-only agents.changed events, reloads only the changed agent, and honors models.changed', async () => {
        const base = new FixtureTransport();
        let agentsSnapshot = await base.getAgents();
        const getAgentModels = vi.fn(async () => answer('opus'));
        const root = make(getAgentModels, async () => agentsSnapshot);

        await root.refreshAgents();
        await root.models.of('claude').load();
        await root.models.of('codex').load();
        getAgentModels.mockClear();

        // Usage-only update on agents.changed must not reload any model list.
        agentsSnapshot = agentsSnapshot.map(agent =>
            agent.id === 'claude' && agent.usage
                ? {
                      ...agent,
                      usage: {
                          ...agent.usage,
                          windows: agent.usage.windows.map(w => ({ ...w, usedPercent: w.usedPercent + 5 })),
                      },
                  }
                : agent
        );
        root.handleEvent({ cursor: 1, at: 0, projectId: 'p-car', data: { type: 'agents.changed' } });
        root.handleEvent({ cursor: 2, at: 0, projectId: 'p-clowdy', data: { type: 'agents.changed' } });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(getAgentModels).not.toHaveBeenCalled();

        // Sign-in change on claude reloads claude only (not codex).
        agentsSnapshot = agentsSnapshot.map(agent =>
            agent.id === 'claude'
                ? { ...agent, signIn: { status: 'signed-in', checkedAt: 2, account: { email: 'other@example.com' } } }
                : agent
        );
        root.handleEvent({ cursor: 3, at: 0, projectId: 'p-car', data: { type: 'agents.changed' } });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(getAgentModels.mock.calls).toEqual([['claude']]);

        // Daemon background refresh announcing models.changed across multiple projects coalesces to one fetch per agent.
        getAgentModels.mockClear();
        root.handleEvent({ cursor: 4, at: 0, projectId: 'p-car', data: { type: 'models.changed', agentId: 'codex' } });
        root.handleEvent({
            cursor: 5,
            at: 0,
            projectId: 'p-clowdy',
            data: { type: 'models.changed', agentId: 'codex' },
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(getAgentModels.mock.calls).toEqual([['codex']]);
    });

    describe('useAgentModels', () => {
        let shown: AgentModelList | undefined;

        function Probe({ agentId }: { agentId: string | undefined }): ReactNode {
            shown = useAgentModels(agentId);

            return null;
        }

        /** Mounts a `Probe` the way a component that asks for a list would be, and gives back what shows it again or removes it. */
        function mount(root: RootStore) {
            const dom = createRoot(document.createElement('div'));

            return {
                show: (agentId: string | undefined) =>
                    act(async () =>
                        dom.render(createElement(RootStoreProvider, { value: root }, createElement(Probe, { agentId })))
                    ),
                unmount: () => act(async () => dom.unmount()),
            };
        }

        it('reads the list when a component first asks, once however often one comes back, and not at all without an agent', async () => {
            const getAgentModels = vi.fn(async () => answer('opus'));
            const root = make(getAgentModels);
            const first = mount(root);

            await first.show('claude');

            expect(shown).toBe(root.models.of('claude'));
            expect(shown?.status).toBe('ready');
            expect(getAgentModels).toHaveBeenCalledTimes(1);
            await first.unmount();

            const second = mount(root);

            await second.show('claude');
            expect(getAgentModels).toHaveBeenCalledTimes(1);
            await second.show(undefined);
            expect(shown).toBeUndefined();
            await second.unmount();

            await mount(root).show(undefined);
            expect(getAgentModels).toHaveBeenCalledTimes(1);
        });
    });
});
