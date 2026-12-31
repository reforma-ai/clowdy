// @vitest-environment happy-dom

import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../../stores';
import { terminalsStoreOf } from '../../terminal/useTerminalsStore';
import { ProviderSignInDialog } from './ProviderSignInDialog';

import type { AgentInfo } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
vi.mock('../../terminal/TerminalView', () => ({
    TerminalView: class {
        mount() {}
        unmount() {}
        fit() {}
        syncTheme() {}
        setAddToChat() {}
        dispose() {}
    },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let base: FixtureTransport;
let close: ReturnType<typeof vi.fn<() => void>>;
const dialog = () => document.querySelector<HTMLElement>('[data-modal^="provider-sign-in-"]')!;
const button = (label: string, within: ParentNode = document) =>
    [...within.querySelectorAll<HTMLElement>('button, a')].find(item => item.textContent?.trim() === label)!;
const press = (element: HTMLElement) => act(async () => element.click());
const tick = (ms: number) =>
    act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
const type = (value: string) =>
    act(async () => {
        const input = dialog().querySelector('input')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });

async function start(id = 'codex', change?: (agent: AgentInfo) => void, transport?: Transport) {
    const data = createFixtureData();
    const agent = data.agents.find(item => item.id === id)!;
    agent.signIn = { status: 'signed-out', checkedAt: 1 };
    change?.(agent);
    base = new FixtureTransport({ data });
    store = new RootStore(transport || base, { storage: { getItem: () => null, setItem: () => {} } });
    await store.load();
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ProviderSignInDialog agentId={id} transport={store.transport} onClose={close} />
            </RootStoreProvider>
        );
    });
    await act(async () => {
        await vi.dynamicImportSettled();
    });
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    toasts.success.mockClear();
    close = vi.fn();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});
afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => reactRoot.unmount());
    container.remove();
    store?.dispose();
    vi.useRealTimers();
});

describe('provider sign-in window', () => {
    it('opens before the link arrives, then finishes link sign-in with the named account', async () => {
        await start();
        expect(dialog().querySelector('a')).toBeNull();
        await tick(500);
        expect(dialog().querySelector('a')?.href).toContain('https://auth.openai.com/');
        expect(button(m.desktop_conversation_done(), dialog())).toBeUndefined();
        await tick(4000);
        expect(close).toHaveBeenCalledOnce();
        expect(toasts.success).toHaveBeenCalledWith(
            expect.objectContaining({ message: m.desktop_sign_in_success({ name: 'dev@example.com' }) })
        );
    });

    it('cancels a running sign-in when the window is closed', async () => {
        await start();
        await tick(500);
        const cancel = dialog().querySelector<HTMLElement>('button[aria-label="Close"]')!;
        await press(cancel);
        await tick(0);
        expect(close).toHaveBeenCalledOnce();
        expect((await base.getAgents()).find(agent => agent.id === 'codex')?.signInSession?.step).toBe('cancelled');
        await tick(5000);
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('recovers a running device-code sign-in without starting another', async () => {
        await start('codex', agent => {
            agent.signInSession = {
                step: 'waiting',
                startedAt: 2,
                url: 'https://auth.openai.com/device',
                code: 'ABCD-1234',
            };
        });
        expect(dialog().querySelector('code')?.textContent).toBe('ABCD-1234');
        expect(dialog().querySelector('a')?.href).toBe('https://auth.openai.com/device');
        expect(button(m.desktop_conversation_done(), dialog())).toBeUndefined();
        expect((await base.getAgents()).find(agent => agent.id === 'codex')?.signInSession?.startedAt).toBe(2);
    });

    it('keeps a bad pasted code beside the input and accepts another one', async () => {
        await start('claude');
        await tick(500);
        await type('bad');
        await press(button(m.desktop_conversation_done(), dialog()));
        expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
        expect(dialog().querySelector('input')?.value).toBe('');
        await tick(4500);
        expect(close).not.toHaveBeenCalled();
        await type('good-SECRET-0123456789');
        await press(button(m.desktop_conversation_done(), dialog()));
        expect(dialog().textContent).not.toContain('good-SECRET-0123456789');
        await tick(500);
        expect(close).toHaveBeenCalledOnce();
    });

    it('keeps a start failure in the window and retries', async () => {
        const data = createFixtureData();
        const source = new FixtureTransport({ data });
        let refused = true;
        const transport = overrideTransport(source, {
            command: async command => {
                if (command.type === 'agent.signIn' && refused) {
                    refused = false;
                    return { ok: false, requestId: 'r1', error: { code: 'invalid', message: 'Provider unavailable' } };
                }
                return source.command(command);
            },
        });
        await start('codex', undefined, transport);
        await tick(0);
        expect(dialog().querySelector('[role="alert"]')).not.toBeNull();
        await press(button(m.desktop_try_again(), dialog()));
        await tick(500);
        expect(dialog().querySelector('a')).not.toBeNull();
        expect(close).not.toHaveBeenCalled();
    });

    it('shows a command with a Done action that reads the account again', async () => {
        await start('codex', agent => {
            agent.canSignIn = false;
            agent.canSignInInTerminal = false;
            agent.login = 'codex login';
        });
        const send = vi.spyOn(store.transport, 'command');
        expect(dialog().querySelector('code')?.textContent).toBe('codex login');
        await press(button(m.desktop_conversation_done(), dialog()));
        await tick(1600);
        expect(send).toHaveBeenCalledWith({ type: 'agents.refresh' });
        expect(close).not.toHaveBeenCalled();
    });

    it('opens the terminal on the selected device and Cancel ends it', async () => {
        await start('codex', agent => {
            agent.canSignIn = false;
            agent.canSignInInTerminal = true;
        });
        const terminalDialog = document.querySelector<HTMLElement>('[data-modal="provider-terminal-codex"]');
        expect(terminalDialog).not.toBeNull();
        expect(terminalsStoreOf(store.transport).signIns.has('codex')).toBe(true);
        await press(button(m.common_cancel(), terminalDialog!));
        expect(terminalsStoreOf(store.transport).signIns.has('codex')).toBe(false);
        expect(close).toHaveBeenCalledOnce();
    });
    it('cancels even when the start request finishes after the window closes', async () => {
        const source = new FixtureTransport();
        let release!: () => void;
        const hold = new Promise<void>(resolve => {
            release = resolve;
        });
        const transport = overrideTransport(source, {
            command: async command => {
                if (command.type === 'agent.signIn') await hold;
                return source.command(command);
            },
        });
        await start('codex', undefined, transport);
        await act(async () => Modal.opened[0]!.cancel());
        await act(async () => release());
        await tick(0);
        expect((await source.getAgents()).find(agent => agent.id === 'codex')?.signInSession?.step).toBe('cancelled');
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('starts anew in a window reopened before the first start answered', async () => {
        const source = new FixtureTransport();
        let release!: () => void;
        const hold = new Promise<void>(resolve => {
            release = resolve;
        });
        const sent: string[] = [];
        const transport = overrideTransport(source, {
            command: async command => {
                sent.push(command.type);
                if (command.type === 'agent.signIn' && sent.length === 1) await hold;
                return source.command(command);
            },
        });
        await start('codex', undefined, transport);
        await act(async () => Modal.opened[0]!.cancel());
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <ProviderSignInDialog key="again" agentId="codex" transport={store.transport} onClose={close} />
                </RootStoreProvider>
            )
        );
        await act(async () => release());
        await tick(500);
        expect(sent.filter(type => type !== 'agents.refresh')).toEqual([
            'agent.signIn',
            'agent.cancelSignIn',
            'agent.signIn',
        ]);
        expect((await source.getAgents()).find(agent => agent.id === 'codex')?.signInSession?.step).toBe('waiting');
        expect(dialog().querySelector('a')).not.toBeNull();
    });

    it('keeps a failed terminal available and retries on request', async () => {
        await start('codex', agent => {
            agent.canSignIn = false;
            agent.canSignInInTerminal = true;
        });
        const terminals = terminalsStoreOf(store.transport);
        const first = terminals.signIns.get('codex')!;
        await act(async () => first.update({ state: 'exited', exitCode: 1 }));
        await tick(1600);
        expect(close).not.toHaveBeenCalled();
        await press(button(m.desktop_try_again()));
        await act(async () => {
            await vi.dynamicImportSettled();
        });
        expect(terminals.signIns.get('codex')?.id).not.toBe(first.id);
        expect(terminals.signIns.get('codex')?.isRunning).toBe(true);
    });
});
