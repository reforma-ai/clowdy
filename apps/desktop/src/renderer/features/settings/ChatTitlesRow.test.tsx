// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { ChatPage } from './ChatPage';

import type { AgentInfo } from '@clowdy/protocol';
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
async function start(base: Transport = transport) {
    store = new RootStore(base, { storage: undefined });
    await store.load();
    await vi.waitFor(() => expect(store.agentsStatus).not.toBe('loading'));
    await draw();
}
function withAgent(id: string, change: (agent: AgentInfo) => void) {
    const data = createFixtureData();
    change(data.agents.find(agent => agent.id === id)!);
    return new FixtureTransport({ data });
}
beforeEach(() => {
    toasts.error.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport();
});
afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});
/** The section of the page that chooses who writes chat titles. */
const chatTitles = () =>
    [...container.querySelectorAll('section')].find(
        section => section.querySelector('h2')?.textContent === 'New chats'
    )!;
const chatTitleSelect = () =>
    [...chatTitles().querySelectorAll<HTMLSelectElement>('select')].find(select =>
        [...select.options].some(option => option.value === '$first-words')
    )!;
/** What the select offers: the hidden form select also holds an empty option, which is no choice. */
const chatTitleOptions = () => [...chatTitleSelect().options].filter(option => option.value !== '');
const chooseChatTitles = (value: string) =>
    act(async () => {
        const select = chatTitleSelect();
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    });

describe('the chat titles row', () => {
    it('is the first thing on the page, one sentence with no period, and starts on the first words of the message', async () => {
        await start();

        expect(chatTitles().textContent).toContain(
            'The first message of a chat that its agent does not name itself is sent to this provider to write a short title'
        );
        expect(chatTitles().textContent).not.toMatch(/title\./);
        expect(chatTitleSelect().value).toBe('$first-words');
        expect(chatTitleOptions().map(option => [option.value, option.textContent])).toEqual([
            ['$first-words', 'First words of the message'],
            ['claude', 'Claude Code'],
            ['codex', 'Codex'],
            ['cursor', 'Cursor'],
        ]);
    });

    it('offers only the providers that can write a title', async () => {
        await start(
            withAgent('codex', agent => {
                delete agent.chatTitles;
            })
        );

        expect(chatTitleOptions().map(option => option.value)).toEqual(['$first-words', 'claude', 'cursor']);
    });

    it('omits disabled and missing title providers while keeping the saved preference', async () => {
        const data = createFixtureData();
        const codex = data.agents.find(agent => agent.id === 'codex')!;
        codex.enabled = false;
        codex.chatTitles = { selected: true };
        data.agents.find(agent => agent.id === 'cursor')!.status = 'missing';
        await start(new FixtureTransport({ data }));

        expect(chatTitleOptions().map(option => option.value)).toEqual(['$first-words', 'claude']);
        expect(chatTitles().textContent).toContain('Codex (unavailable)');
        expect(codex.chatTitles.selected).toBe(true);
    });

    it('sends the choice to the daemon, shows it chosen, and goes back to the first words', async () => {
        await start();
        await chooseChatTitles('cursor');
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'cursor')?.chatTitles).toEqual({ selected: true })
        );
        await draw();

        expect(store.agents.filter(agent => agent.chatTitles?.selected).map(agent => agent.id)).toEqual(['cursor']);
        expect(chatTitleSelect().value).toBe('cursor');

        await chooseChatTitles('$first-words');
        await vi.waitFor(() => expect(store.agents.some(agent => agent.chatTitles?.selected)).toBe(false));
        await draw();

        expect(chatTitleSelect().value).toBe('$first-words');
    });

    it('says why the chosen provider cannot write a title yet, and keeps its choice', async () => {
        await start(
            withAgent('codex', agent => {
                agent.chatTitles = { selected: true };
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
            })
        );

        expect(chatTitleSelect().value).toBe('codex');
        expect(chatTitles().textContent).toContain(
            'Codex is not signed in, so these chats keep the first words of the message'
        );
    });

    it('says where the message goes when the chosen provider writes with the model the person set up in it, and does not claim it stays on the machine', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.chatTitles = { selected: true, ownModel: true };
            })
        );

        expect(chatTitles().textContent).toContain(
            'Cursor sends the message to the model you set up in it, which keeps it on this machine only if that model runs here'
        );
        expect(chatTitles().textContent).not.toMatch(/runs here\./);
    });

    it('says what a title costs when the chosen provider bills it, and nothing when it does not', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.chatTitles = { selected: true };
                agent.textNote =
                    'Each commit message, pull request description and chat title counts as one premium request';
            })
        );

        expect(chatTitles().textContent).toContain(
            'Each commit message, pull request description and chat title counts as one premium request'
        );
        expect(chatTitles().textContent).not.toContain('the model you set up');

        await start(
            withAgent('cursor', agent => {
                agent.chatTitles = { selected: true };
            })
        );

        expect(chatTitles().textContent).not.toContain('premium request');
    });

    it('says nothing of a model of the person when the provider writes with its own', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.chatTitles = { selected: true };
            })
        );

        expect(chatTitles().textContent).not.toContain('the model you set up');
    });

    it('keeps each notice of the chosen provider on a line of its own', async () => {
        await start(
            withAgent('codex', agent => {
                agent.chatTitles = { selected: true, ownModel: true };
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
                agent.textNote = 'Each chat title counts as one premium request';
            })
        );

        const lines = [...chatTitles().querySelectorAll('p')].map(line => line.textContent);

        expect(lines).toEqual([
            'Codex is not signed in, so these chats keep the first words of the message',
            'Codex sends the message to the model you set up in it, which keeps it on this machine only if that model runs here',
            'Each chat title counts as one premium request',
        ]);
    });

    it('says the agents could not be read in the title row, and reads them again on Try again', async () => {
        let down = true;
        const base = overrideTransport(transport, {
            getAgents: async () => {
                if (down) throw new Error('Daemon down');

                return transport.getAgents();
            },
        });

        await start(base);

        expect(chatTitles().textContent).toContain('Title provider');
        expect(chatTitles().textContent).toContain('The agents could not be loaded. Daemon down');
        expect(chatTitleSelect()).toBeUndefined();

        down = false;
        await act(async () => {
            [...chatTitles().querySelectorAll('button')].find(button => button.textContent === 'Try again')!.click();
        });
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await draw();

        expect(chatTitleSelect().value).toBe('$first-words');
        expect(chatTitles().textContent).not.toContain('could not be loaded');
    });

    it('tells the person when the daemon refuses, and the choice stays as it was', async () => {
        const refused = { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } } as const;

        await start(overrideTransport(transport, { command: async () => refused }));
        await chooseChatTitles('claude');
        await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledWith({ message: 'Refused' }));
        await draw();

        expect(chatTitleSelect().value).toBe('$first-words');
    });
});
