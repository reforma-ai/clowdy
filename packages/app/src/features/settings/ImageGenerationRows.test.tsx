// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { ChatPage } from './ChatPage';
import { buildDynamicSettingsEntries, searchSettings } from './settingsSearchIndex';

import type { AgentInfo, ImageGenerationChoice } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const toasts = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let transport: FixtureTransport;

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ChatPage />
            </RootStoreProvider>
        );
    });

/** The fixture's agents, with Antigravity beside them: with Codex, the agents that generate images for the others. */
function createImageData() {
    const data = createFixtureData();
    const codex = data.agents.find(agent => agent.id === 'codex')!;

    data.agents.push({ ...structuredClone(codex), id: 'antigravity', name: 'Antigravity' });

    return data;
}

async function start(base: Transport = transport) {
    store = new RootStore(base, { storage: undefined });
    await store.load();
    await vi.waitFor(() => expect(store.agentsStatus).not.toBe('loading'));
    await draw();
}

function withAgents(change: (agents: AgentInfo[]) => void) {
    const data = createImageData();
    change(data.agents);
    return new FixtureTransport({ data });
}

function setChoice(agents: AgentInfo[], choice: ImageGenerationChoice) {
    for (const agent of agents) {
        if (agent.imageGeneration) agent.imageGeneration = { ...agent.imageGeneration, choice };
    }
}

beforeEach(() => {
    toasts.error.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport({ data: createImageData() });
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});

const providerRow = () => container.querySelector('[data-settings-search-id="chat.image-provider"]');
const fallbackRow = () => container.querySelector('[data-settings-search-id="chat.image-fallback"]');
const selectOf = (row: Element | null) => row?.querySelector<HTMLSelectElement>('select') ?? null;
const optionsOf = (select: HTMLSelectElement | null) =>
    [...(select?.options ?? [])]
        .filter(option => option.value !== '')
        .map(option => [option.value, option.textContent]);
const choose = (select: HTMLSelectElement, value: string) =>
    act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });

describe('image generation rows in Settings > Chat', () => {
    it('shows Image provider and Fallback with capable providers and expected descriptions', async () => {
        await start();

        expect(providerRow()?.textContent).toContain(
            'Prompts from agents without an image tool go to this provider and use its limits. Agents with an image tool of their own use theirs.'
        );
        expect(fallbackRow()?.textContent).toContain(
            'Used when the chosen provider is unavailable, out of limits or fails'
        );
        expect(fallbackRow()?.textContent).not.toMatch(/fails\./);

        expect(selectOf(providerRow())?.value).toBe('$automatic');
        expect(optionsOf(selectOf(providerRow()))).toEqual([
            ['$automatic', 'Automatic'],
            ['codex', 'Codex'],
            ['antigravity', 'Antigravity'],
            ['$off', 'Off'],
        ]);
        expect(selectOf(fallbackRow())?.value).toBe('$none');
        expect(optionsOf(selectOf(fallbackRow()))).toEqual([
            ['$none', 'None'],
            ['codex', 'Codex'],
            ['antigravity', 'Antigravity'],
        ]);
    });

    it('hides both rows on a device whose daemon has no AgentInfo.imageGeneration', async () => {
        await start(
            withAgents(agents => {
                for (const agent of agents) delete agent.imageGeneration;
            })
        );

        expect(providerRow()).toBeNull();
        expect(fallbackRow()).toBeNull();
    });

    it('hides Fallback when Off is selected, and excludes the chosen provider from Fallback', async () => {
        await start();

        await choose(selectOf(providerRow())!, 'codex');
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'codex')?.imageGeneration?.choice).toEqual({
                mode: 'provider',
                provider: 'codex',
                fallback: null,
            })
        );
        await draw();

        expect(optionsOf(selectOf(fallbackRow()))).toEqual([
            ['$none', 'None'],
            ['antigravity', 'Antigravity'],
        ]);

        await choose(selectOf(fallbackRow())!, 'antigravity');
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'codex')?.imageGeneration?.choice).toEqual({
                mode: 'provider',
                provider: 'codex',
                fallback: 'antigravity',
            })
        );
        await draw();

        // Choosing the current fallback as the primary clears the fallback so the daemon never gets provider === fallback.
        await choose(selectOf(providerRow())!, 'antigravity');
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'antigravity')?.imageGeneration?.choice).toEqual({
                mode: 'provider',
                provider: 'antigravity',
                fallback: null,
            })
        );
        await draw();

        await choose(selectOf(providerRow())!, '$off');
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'codex')?.imageGeneration?.choice).toEqual({ mode: 'off' })
        );
        await draw();

        expect(fallbackRow()).toBeNull();
    });

    it('shows unavailable states for a chosen provider or fallback that is off, missing or signed out', async () => {
        await start(
            withAgents(agents => {
                const codex = agents.find(agent => agent.id === 'codex')!;
                const antigravity = agents.find(agent => agent.id === 'antigravity')!;
                codex.enabled = false;
                antigravity.signIn = { status: 'signed-out', checkedAt: 1 };
                setChoice(agents, { mode: 'provider', provider: 'codex', fallback: 'antigravity' });
            })
        );

        expect(providerRow()?.textContent).toContain('Codex (unavailable)');
        expect(providerRow()?.textContent).toContain(
            'Codex is switched off, so agents without an image tool cannot generate images'
        );
        expect(fallbackRow()?.textContent).toContain(
            'Antigravity is not signed in, so it cannot be used as a fallback'
        );

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        store.dispose();

        await start(
            withAgents(agents => {
                const codex = agents.find(agent => agent.id === 'codex')!;
                codex.status = 'missing';
                setChoice(agents, { mode: 'provider', provider: 'codex', fallback: 'antigravity' });
            })
        );

        expect(providerRow()?.textContent).toContain('Codex (unavailable)');
        expect(providerRow()?.textContent).toContain('Codex is not installed, so Antigravity is used instead');
    });

    it('reports daemon refusal in a toast and keeps the previous selection', async () => {
        const refused = { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } } as const;
        await start(overrideTransport(transport, { command: async () => refused }));

        await choose(selectOf(providerRow())!, 'codex');
        await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledWith({ message: 'Refused' }));
        await draw();

        expect(selectOf(providerRow())?.value).toBe('$automatic');
    });

    it('indexes Image provider and Fallback in settings search', () => {
        const data = createImageData();
        const dynamic = buildDynamicSettingsEntries({ agents: data.agents });
        const pages = [{ id: 'chat' as const, label: 'Chat' }];

        const imageResults = searchSettings('image provider', pages, dynamic);
        expect(imageResults.some(result => result.targetId === 'chat.image-provider')).toBe(true);

        const fallbackResults = searchSettings('fallback', pages, dynamic);
        expect(fallbackResults.some(result => result.targetId === 'chat.image-fallback')).toBe(true);
    });
});
