// @vitest-environment happy-dom

import { Modal } from '@clowdy/components/Modal';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enrolledDaemonId } from '../../../bridge/daemons';
import { createFixtureData } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { terminalsStoreOf } from '../../terminal/useTerminalsStore';
import { named } from '../accessibleName';
import { ProvidersPage } from './ProvidersPage';

import type { AgentInfo, AgentModels, CommandResult } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => {
    const queue = { add: vi.fn((_options: unknown) => 'progress'), close: vi.fn() };
    return {
        error: vi.fn<(options: { message: string }) => void>(),
        success: vi.fn(),
        queue,
        progress: (options: unknown) => {
            const key = queue.add(options);
            return { close: () => queue.close(key) };
        },
    };
});

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

// xterm needs a layout engine: the card only mounts the view and tells it to go.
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

/*
 * The Providers page on the fixture daemon. The test build has no MobX observer plugin, so the page is drawn again by hand
 * after the store changes, as the observer does in the app.
 */

const storage = { getItem: () => null, setItem: () => undefined };

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let transport: FixtureTransport;

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ProvidersPage />
            </RootStoreProvider>
        );
    });

/** Starts the store on `transport` and waits until the agents are in. */
async function start(base: Transport = transport) {
    store = new RootStore(base, { storage });
    await store.load();
    await vi.waitFor(() => expect(store.agentsStatus).not.toBe('loading'));
    await draw();
}

const card = (name: string) => container.querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;
const button = (within: ParentNode, label: string) =>
    [...within.querySelectorAll<HTMLElement>('button, a')].find(
        element => element.textContent?.trim() === label || element.getAttribute('aria-label') === label
    );
const press = (element: HTMLElement | undefined) => act(async () => element!.click());
const switchOf = (within: ParentNode, label: string) => named<HTMLInputElement>(within, 'input', label)!;

const permissionSelect = (within: ParentNode) => within.querySelector<HTMLSelectElement>('select')!;
/** The agents of the fixture with `change` applied to the one called `id`. */
function withAgent(id: string, change: (agent: AgentInfo) => void) {
    const data = createFixtureData();

    change(data.agents.find(agent => agent.id === id)!);

    return new FixtureTransport({ data });
}

beforeEach(() => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    toasts.queue.add.mockReset().mockReturnValue('progress');
    toasts.queue.close.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport();
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});

describe('chat titles', () => {
    it('does not offer the global title provider setting', async () => {
        await start();
        expect(named(container, 'select', 'Title provider')).toBeNull();
        expect(container.textContent).not.toContain('Title provider');
    });
});

describe('the cards', () => {
    it('has one card each for Claude, Codex and Cursor, with who is signed in and the plan', async () => {
        await start();

        expect(
            [...container.querySelectorAll('section[aria-label]')]
                .map(section => section.getAttribute('aria-label'))
                .filter(label => ['Claude Code', 'Codex', 'Cursor'].includes(label!))
        ).toEqual(['Claude Code', 'Codex', 'Cursor']);
        expect(card('Claude Code').textContent).toContain('dev@example.com');
        expect(card('Claude Code').textContent).toContain('Max');
        expect(card('Codex').textContent).toContain('Plus');
        expect(card('Cursor').textContent).toContain('Pro+');
    });

    it('shows registered built-in and custom agents in the daemon order', async () => {
        const data = createFixtureData();
        data.agents = [
            { id: 'gemini', name: 'Gemini', custom: false, enabled: true, status: 'ready', launch: 'gemini' },
            { id: 'local', name: 'Local', custom: true, enabled: true, status: 'ready', launch: 'local' },
        ];
        await start(new FixtureTransport({ data }));

        expect(
            [...container.querySelectorAll('section[aria-label]')].map(section => section.getAttribute('aria-label'))
        ).toEqual(['Gemini', 'Local', 'Custom']);
        expect(switchOf(card('Local'), 'Use Local in Clowdy').checked).toBe(true);
    });

    it('keeps custom arguments when updating the command', async () => {
        const data = createFixtureData();
        data.agents.push({
            id: 'custom',
            name: 'Custom',
            custom: true,
            enabled: true,
            status: 'ready',
            launch: 'old acp',
            customCommand: { command: 'old', args: ['acp', '--flag'] },
        });
        await start(new FixtureTransport({ data }));
        const command = vi.spyOn(store, 'command').mockResolvedValue({ ok: true, requestId: '1', data: {} });
        const field = card('Custom').querySelector<HTMLInputElement>('input[type="text"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'new acp --flag');
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await press(button(card('Custom'), 'Save'));
        expect(command).toHaveBeenCalledWith({
            type: 'agent.update',
            id: 'custom',
            command: 'new',
            args: ['acp', '--flag'],
        });
    });

    it('adds a custom agent from one command line', async () => {
        const getAgentModels = vi.fn(async () => ({ state: 'unavailable' as const, models: [] }));
        await start(overrideTransport(transport, { getAgentModels }));
        const command = vi.spyOn(store, 'command').mockResolvedValue({ ok: true, requestId: '1', data: {} });
        const custom = card('Custom');
        await press(switchOf(custom, 'Use Custom in Clowdy'));
        const field = custom.querySelector<HTMLInputElement>('input[type="text"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
                field,
                'my-agent acp --flag'
            );
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await press(button(custom, 'Save'));
        expect(command).toHaveBeenCalledWith({
            type: 'agent.add',
            id: 'custom',
            name: 'Custom',
            command: 'my-agent',
            args: ['acp', '--flag'],
        });
        expect(getAgentModels).toHaveBeenCalledWith('custom', true);
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Command saved' });
    });

    it('does not submit the same command twice and allows retry after a refusal', async () => {
        await start();
        let finish!: (result: CommandResult) => void;
        const pending = new Promise<CommandResult>(resolve => {
            finish = resolve;
        });
        const command = vi.spyOn(store, 'command').mockReturnValueOnce(pending);
        const custom = card('Custom');
        await press(switchOf(custom, 'Use Custom in Clowdy'));
        const field = custom.querySelector<HTMLInputElement>('input[type="text"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'hermes acp');
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const save = button(custom, 'Save')!;
        await act(async () => {
            save.click();
            save.click();
        });
        expect(command).toHaveBeenCalledTimes(1);
        await act(async () => finish({ ok: false, requestId: '1', error: { code: 'invalid', message: 'Refused' } }));
        expect(toasts.error).toHaveBeenCalledWith({ message: 'Refused' });
        command.mockResolvedValue({ ok: true, requestId: '2', data: {} });
        await press(button(custom, 'Save'));
        expect(command).toHaveBeenCalledTimes(2);
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Command saved' });
    });

    it('shows why a custom agent could not be checked', async () => {
        const data = createFixtureData();
        data.agents.push({
            id: 'custom',
            name: 'Custom',
            custom: true,
            enabled: true,
            status: 'ready',
            launch: 'broken',
            customCommand: { command: 'broken', args: [] },
        });
        const base = new FixtureTransport({ data });
        await start(
            overrideTransport(base, {
                getAgentModels: async () => ({ state: 'error', models: [], detail: 'Custom did not answer in time' }),
            })
        );
        await vi.waitFor(() => expect(store.models.of('custom').status).toBe('ready'));
        await draw();
        expect(card('Custom').textContent).toContain('Custom did not answer in time');
    });

    it('keeps the custom card and its input when the agent is added', async () => {
        await start();
        const previousCard = card('Custom');
        await press(switchOf(previousCard, 'Use Custom in Clowdy'));
        const previousInput = previousCard.querySelector<HTMLInputElement>('input[type="text"]')!;
        runInAction(() => {
            store.agents = [
                ...store.agents,
                {
                    id: 'custom',
                    name: 'Custom',
                    custom: true,
                    enabled: true,
                    status: 'ready',
                    launch: 'hermes acp',
                    customCommand: { command: 'hermes', args: ['acp'] },
                },
            ];
        });
        await draw();
        expect(card('Custom')).toBe(previousCard);
        expect(card('Custom').querySelector('input[type="text"]')).toBe(previousInput);
        expect(previousInput.value).toBe('hermes acp');
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(previousInput, 'draft acp');
            previousInput.dispatchEvent(new Event('input', { bubbles: true }));
        });
        runInAction(() => {
            store.agents = store.agents.map(agent =>
                agent.id === 'custom' ? { ...agent, customCommand: { command: 'external', args: ['acp'] } } : agent
            );
        });
        await draw();
        expect(previousInput.value).toBe('draft acp');
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
                previousInput,
                'external acp'
            );
            previousInput.dispatchEvent(new Event('input', { bubbles: true }));
        });
        runInAction(() => {
            store.agents = store.agents.map(agent =>
                agent.id === 'custom' ? { ...agent, customCommand: { command: 'next', args: ['acp'] } } : agent
            );
        });
        await draw();
        expect(previousInput.value).toBe('next acp');
    });

    it('automatically shows the available capabilities without a check button', async () => {
        const getAgentModels = vi.fn(async () => ({
            state: 'ok' as const,
            models: [{ id: 'one', name: 'One', efforts: ['high'], supportsFast: true }],
        }));
        const data = createFixtureData();
        data.agents.find(agent => agent.id === 'claude')!.canCompact = true;
        await start(overrideTransport(new FixtureTransport({ data }), { getAgentModels }));
        await draw();
        expect(getAgentModels).toHaveBeenCalledWith('claude');
        expect(card('Claude Code').textContent).toContain('1 model');
        expect(card('Claude Code').textContent).toContain('Reasoning options');
        expect(card('Claude Code').textContent).toContain('Fast mode');
        expect(card('Claude Code').textContent).not.toContain('on some models');
        expect(card('Claude Code').textContent).toContain('Compact context');
        expect(button(card('Claude Code'), 'Check')).toBeUndefined();
    });

    it('shows localStorage-hydrated capabilities immediately and keeps them if the background check fails', async () => {
        let rejectRead!: (err: Error) => void;
        const getAgentModels = vi.fn(
            (id: string) =>
                new Promise<AgentModels>((resolve, reject) => {
                    if (id === 'claude') rejectRead = reject;
                    else resolve({ state: 'ok', models: [] });
                })
        );
        const backing = new Map<string, string>([
            [
                'clowdy:models-cache:local',
                JSON.stringify({
                    claude: {
                        state: 'ok',
                        models: [{ id: 'one', name: 'One', efforts: ['high'], supportsFast: true }],
                        fetchedAt: Date.now(),
                    },
                }),
            ],
        ]);
        const cachedStorage = {
            getItem: (key: string) => backing.get(key) ?? null,
            setItem: (key: string, value: string) => void backing.set(key, value),
        };
        store = new RootStore(overrideTransport(new FixtureTransport(), { getAgentModels }), {
            storage: cachedStorage,
        });
        await store.load();
        await vi.waitFor(() => expect(store.agentsStatus).not.toBe('loading'));
        await draw();

        expect(card('Claude Code').textContent).toContain('1 model');
        expect(card('Claude Code').textContent).not.toContain('Checking capabilities');

        await act(async () => {
            rejectRead(new Error('offline'));
            await new Promise(resolve => setTimeout(resolve, 0));
        });
        await draw();

        expect(card('Claude Code').textContent).toContain('1 model');
        expect(store.models.of('claude').status).toBe('ready');
    });

    it('does not query a disabled provider until it is enabled', async () => {
        const getAgentModels = vi.fn(async () => ({ state: 'ok' as const, models: [{ id: 'one', name: 'One' }] }));
        const data = createFixtureData();
        data.agents.find(agent => agent.id === 'claude')!.enabled = false;
        await start(overrideTransport(new FixtureTransport({ data }), { getAgentModels }));
        expect(getAgentModels).not.toHaveBeenCalledWith('claude');
        await press(switchOf(card('Claude Code'), 'Use Claude Code in Clowdy'));
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'claude')?.enabled).toBe(true));
        await draw();
        expect(getAgentModels).toHaveBeenCalledWith('claude');
    });

    it('keeps known features but hides the old model list after sign-out', async () => {
        const getAgentModels = vi.fn(async () => ({ state: 'ok' as const, models: [{ id: 'one', name: 'One' }] }));
        const data = createFixtureData();
        data.agents.find(agent => agent.id === 'claude')!.canCompact = true;
        await start(overrideTransport(new FixtureTransport({ data }), { getAgentModels }));
        await draw();
        expect(card('Claude Code').textContent).toContain('1 model');
        runInAction(() => {
            store.agents = store.agents.map(agent =>
                agent.id === 'claude' ? { ...agent, signIn: { status: 'signed-out', checkedAt: 1 } } : agent
            );
        });
        await draw();
        expect(card('Claude Code').textContent).toContain('Compact context');
        expect(card('Claude Code').textContent).not.toContain('1 model');
    });

    it('refreshes capabilities when the signed-in account changes', async () => {
        let reads = 0;
        const getAgentModels = vi.fn(async (id: string) => ({
            state: 'ok' as const,
            models:
                id === 'claude' && reads++ > 0
                    ? [
                          { id: 'a', name: 'A' },
                          { id: 'b', name: 'B' },
                      ]
                    : [{ id: 'a', name: 'A' }],
        }));
        await start(overrideTransport(transport, { getAgentModels }));
        await draw();
        expect(card('Claude Code').textContent).toContain('1 model');
        runInAction(() => {
            store.agents = store.agents.map(agent =>
                agent.id === 'claude'
                    ? {
                          ...agent,
                          signIn: { status: 'signed-in', checkedAt: 2, account: { email: 'other@example.com' } },
                      }
                    : agent
            );
        });
        await draw();
        await draw();
        expect(card('Claude Code').textContent).toContain('2 models');
    });

    it('rechecks after sign-in, but not on a routine account poll', async () => {
        const getAgentModels = vi.fn(async (_id: string) => ({ state: 'error' as const, models: [] }));
        await start(overrideTransport(transport, { getAgentModels }));
        const count = () => getAgentModels.mock.calls.filter(([id]) => id === 'claude').length;
        const initial = count();
        runInAction(() => {
            store.agents = store.agents.map(agent =>
                agent.id === 'claude' && agent.signIn
                    ? { ...agent, signIn: { ...agent.signIn, checkedAt: agent.signIn.checkedAt + 1 } }
                    : agent
            );
        });
        await draw();
        expect(count()).toBe(initial);
        runInAction(() => {
            store.agents = store.agents.map(agent =>
                agent.id === 'claude' ? { ...agent, signInSession: { step: 'done', startedAt: 123 } } : agent
            );
        });
        await draw();
        expect(count()).toBe(initial + 1);
    });

    it('draws a bar for every window of the usage, with the percent used and the time to reset', async () => {
        await start();

        const bars = [...card('Claude Code').querySelectorAll('[role="progressbar"]')];

        expect(bars.map(bar => bar.getAttribute('aria-label'))).toEqual(['Session used', 'Week used', 'Fable used']);
        expect(bars.map(bar => bar.getAttribute('aria-valuenow'))).toEqual(['8', '20', '0']);
        expect(card('Claude Code').textContent).toMatch(/8%.*?2\dm/);
        expect(card('Cursor').textContent).toContain('Plan usage');
        expect(card('Cursor').textContent).toMatch(/25d 2\dh|26d/);
    });

    it('lists the provider settings but leaves commit messages to Source Control', async () => {
        await start();

        expect(switchOf(card('Claude Code'), 'Memory').checked).toBe(false);
        expect(switchOf(card('Claude Code'), '1M-token context').checked).toBe(true);
        expect(named(card('Claude Code'), 'input', 'Commit messages')).toBeNull();
        expect(named(card('Codex'), 'input', 'Commit messages')).toBeNull();
        expect(named(card('Cursor'), 'input', 'Suggest next messages')).toBeNull();
    });

    it('hides the custom command input when custom is unconfigured or disabled, while keeping Advanced', async () => {
        await start();
        const unconfiguredCustom = card('Custom');
        expect(unconfiguredCustom.textContent).toContain('Turn on to add a command');
        expect(unconfiguredCustom.querySelector('input[type="text"]')).toBeNull();
        expect(switchOf(unconfiguredCustom, 'Use Custom in Clowdy').checked).toBe(false);

        const data = createFixtureData();
        data.agents.push({
            id: 'custom',
            name: 'Custom',
            custom: true,
            enabled: false,
            status: 'disabled',
            launch: 'hermes acp',
            customCommand: { command: 'hermes', args: ['acp'] },
        });
        await start(new FixtureTransport({ data }));
        const disabledCustom = card('Custom');
        expect(disabledCustom.textContent).toContain('Turned off in Clowdy');
        expect(disabledCustom.querySelector('input[type="text"]')).toBeNull();
        expect(button(disabledCustom, 'Save')).toBeUndefined();
        expect(button(disabledCustom, 'Advanced')).toBeDefined();

        const command = vi.spyOn(store, 'command');
        await press(switchOf(disabledCustom, 'Use Custom in Clowdy'));
        expect(command).toHaveBeenCalledWith({ type: 'agent.update', id: 'custom', enabled: true });
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'custom')?.enabled).toBe(true));
        await draw();
        expect(card('Custom').querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe('hermes acp');
        expect(button(card('Custom'), 'Save')).toBeDefined();
    });

    it('offers the supplied installation guide when turning on a missing provider', async () => {
        await start(
            withAgent('codex', agent => {
                agent.status = 'missing';
                agent.installGuide = 'https://example.org/setup';
                delete agent.signIn;
                delete agent.usage;
            })
        );

        expect(card('Codex').textContent).toContain('Not installed');
        expect(card('Codex').textContent).not.toContain('turn on to install');
        expect(button(card('Codex'), 'Open installation guide')).toBeUndefined();
        const command = vi.spyOn(store, 'command');
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        expect(command).toHaveBeenCalledWith({ type: 'agents.refresh' });
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(button(dialog, 'Open installation guide')?.getAttribute('href')).toBe('https://example.org/setup');
        expect(button(dialog, 'Check again')).toBeUndefined();
        expect(dialog.textContent).not.toContain('Install in the selected environment');
    });

    it('enables a missing provider directly when the pre-dialog check finds it installed', async () => {
        const data = createFixtureData();
        const codex = data.agents.find(agent => agent.id === 'codex')!;
        codex.status = 'missing';
        codex.enabled = false;
        codex.canInstall = true;
        delete codex.path;
        await start(new FixtureTransport({ data }));
        const origCommand = store.command.bind(store);
        const command = vi.spyOn(store, 'command').mockImplementation(async cmd => {
            if (cmd.type === 'agents.refresh') {
                codex.status = 'ready';
                codex.path = '/usr/bin/codex';
            }
            return origCommand(cmd);
        });
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        expect(command).toHaveBeenCalledWith({ type: 'agents.refresh' });
        await vi.waitFor(() =>
            expect(command).toHaveBeenCalledWith({ type: 'agent.update', id: 'codex', enabled: true })
        );
        expect(document.querySelector('[role="dialog"]')).toBeNull();
    });

    it('confirms installation when turning on a missing provider and refreshes when ready', async () => {
        await start(
            withAgent('codex', agent => {
                agent.status = 'missing';
                agent.enabled = false;
                agent.canInstall = true;
                delete agent.path;
            })
        );
        const command = vi.spyOn(store, 'command');
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        expect(command).toHaveBeenCalledTimes(1);
        expect(command).toHaveBeenCalledWith({ type: 'agents.refresh' });
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog.textContent).toContain('Would you like to install Codex?');
        expect(button(dialog, 'Check again')).toBeUndefined();
        await press(button(dialog, 'Install'));
        expect(command).toHaveBeenCalledWith({ type: 'agent.update', id: 'codex', enabled: true });
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'codex', action: 'install' });
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'codex')?.status).toBe('ready'));
    });

    it('confirms before installing a missing provider with the vendor installer and shows the command', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.status = 'missing';
                agent.canInstall = true;
                agent.installCommand = 'curl -fsSL https://example.org/install.sh | bash';
                delete agent.path;
                delete agent.signIn;
                delete agent.usage;
            })
        );
        const command = vi.spyOn(store, 'command');
        await press(switchOf(card('Cursor'), 'Use Cursor in Clowdy'));
        expect(command).toHaveBeenCalledTimes(1);
        expect(command).toHaveBeenCalledWith({ type: 'agents.refresh' });
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog.textContent).toContain('This command will be run:');
        expect(dialog.querySelector('pre code')?.textContent).toBe('curl -fsSL https://example.org/install.sh | bash');
        expect(dialog.textContent).not.toContain('Runs ');
        expect(button(dialog, 'Check again')).toBeUndefined();
        await press(button(dialog, 'Install'));
        expect(command).toHaveBeenCalledTimes(2);
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'cursor', action: 'install' });
        await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'cursor')?.status).toBe('ready'));
        await draw();
        expect(toasts.success).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cursor' }));
        await vi.waitFor(() => expect(document.querySelector('[data-modal="provider-update-cursor"]')).toBeNull());
    });

    it('shows what the installer prints while it runs', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.status = 'missing';
                agent.canInstall = true;
                agent.maintenance = { state: 'running', action: 'install', message: 'Unpacking the binary' };
                delete agent.path;
            })
        );
        expect(button(card('Cursor'), 'Installing')).toBeDefined();
        expect(card('Cursor').textContent).toContain('Unpacking the binary');
        expect(button(card('Cursor'), 'Install')).toBeUndefined();
    });

    it('shows a provider-declared managed installation consequence in the install dialog', async () => {
        await start(
            withAgent('codex', agent => {
                agent.status = 'missing';
                agent.canInstall = true;
                agent.maintenanceNote = 'Managed installation changes plugin updates';
            })
        );
        expect(card('Codex').textContent).not.toContain('Managed installation changes plugin updates');
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
            'Managed installation changes plugin updates'
        );
    });

    it('starts an update only when the daemon offers a managed update', async () => {
        await start(
            withAgent('codex', agent => {
                agent.canUpdate = true;
                agent.release = { state: 'available', latestVersion: '1.2.3' };
            })
        );
        const command = vi.spyOn(store, 'command');
        await press(button(card('Codex'), 'Update available'));
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'codex', action: 'update' });
    });

    it('updates a copy the person installed with its own updater and says what changed', async () => {
        await start(
            withAgent('codex', agent => {
                agent.canUpdate = true;
                agent.updateCommand = 'codex update';
                agent.release = { state: 'available', latestVersion: '0.172.0' };
            })
        );
        expect(card('Codex').textContent).toContain('v0.166.0');
        const command = vi.spyOn(store, 'command');
        await press(button(card('Codex'), 'Update available'));
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'codex', action: 'update' });
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'codex')?.maintenance?.state).toBe('done')
        );
        await draw();
        expect(toasts.success).toHaveBeenCalledWith({ title: 'Codex', message: 'Updated from 0.166.0 to 0.172.0' });
        await vi.waitFor(() => expect(document.querySelector('[data-modal="provider-update-codex"]')).toBeNull());
        expect(card('Codex').textContent).toContain('v0.172.0');
        expect(button(card('Codex'), 'Update available')).toBeUndefined();
    });

    it('closes the update window when the daemon refuses to start', async () => {
        const base = withAgent('codex', agent => {
            agent.canUpdate = true;
            agent.release = { state: 'available', latestVersion: '0.172.0' };
        });
        const refused = { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } } as const;
        await start(overrideTransport(base, { command: async () => refused }));
        await press(button(card('Codex'), 'Update available'));
        await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
        expect(toasts.error).toHaveBeenCalledWith({ message: 'Refused' });
    });

    it('shows what the CLI said when its update failed', async () => {
        await start(
            withAgent('codex', agent => {
                agent.canUpdate = true;
                agent.updateCommand = 'codex update';
                agent.release = { state: 'available', latestVersion: '0.172.0' };
                agent.maintenance = {
                    state: 'failed',
                    action: 'update',
                    message: 'Error: EACCES: permission denied, rename /x/codex',
                };
            })
        );
        expect(card('Codex').textContent).toContain('Error: EACCES: permission denied, rename /x/codex');
        expect(button(card('Codex'), 'Update available')).toBeDefined();
    });

    it('asks a CLI that updates itself to update even when nothing says a newer version exists', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.canUpdate = true;
                agent.updateCommand = 'cursor-agent update';
                delete agent.release;
            })
        );
        expect(button(card('Cursor'), 'Update available')).toBeUndefined();
        const command = vi.spyOn(store, 'command');
        await press(button(card('Cursor'), 'Update'));
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'cursor', action: 'update' });
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'cursor')?.maintenance?.state).toBe('done')
        );
    });

    it('updates every provider with a newer version from one button, and offers it only when there is one', async () => {
        await start();
        expect(button(container, 'Update all')).toBeUndefined();
        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        store.dispose();

        const data = createFixtureData();
        for (const id of ['codex', 'cursor']) {
            const agent = data.agents.find(candidate => candidate.id === id)!;
            agent.canUpdate = true;
            agent.updateCommand = `${id} update`;
            agent.release = { state: 'available', latestVersion: '9.9.9' };
        }
        await start(new FixtureTransport({ data }));
        expect(container.textContent).toContain('2 updates are available');
        const command = vi.spyOn(store, 'command');
        await press(button(container, 'Update all'));
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'codex', action: 'update' });
        expect(command).toHaveBeenCalledWith({ type: 'agent.maintain', id: 'cursor', action: 'update' });
        expect(command).not.toHaveBeenCalledWith({ type: 'agent.maintain', id: 'claude', action: 'update' });
        await vi.waitFor(() =>
            expect(store.agents.filter(agent => agent.maintenance?.state === 'done').map(agent => agent.id)).toEqual([
                'codex',
                'cursor',
            ])
        );
        await draw();
        expect(button(container, 'Update all')).toBeUndefined();
    });

    it('shows update progress instead of an action while an update runs', async () => {
        await start(
            withAgent('codex', agent => {
                agent.canUpdate = true;
                agent.release = { state: 'available', latestVersion: '1.2.3' };
                agent.maintenance = { state: 'running', action: 'update' };
            })
        );
        expect(button(card('Codex'), 'Update available')).toBeUndefined();
        expect(card('Codex').querySelector('[role="status"]')?.textContent).toContain('Updating');
    });

    it('shows managed installation output without presenting it as an interactive terminal', async () => {
        await start(
            withAgent('codex', agent => {
                agent.status = 'missing';
                agent.maintenance = { state: 'running', action: 'install', log: 'Downloading package' };
            })
        );
        await press(button(card('Codex'), 'Installing'));
        await vi.waitFor(() =>
            expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Downloading package')
        );
        expect(document.querySelector('[role="dialog"] [data-terminal]')).toBeNull();
        expect(button(document, 'Cancel')).toBeUndefined();
    });

    it('closes an interactive update terminal without stopping its process', async () => {
        const base = withAgent('codex', agent => {
            agent.canUpdate = true;
            agent.maintenance = {
                state: 'running',
                action: 'update',
                terminal: {
                    id: 'terminal-update',
                    projectId: 'p1',
                    folderId: 'f1',
                    cwd: '/tmp',
                    shell: 'operation',
                    cols: 80,
                    rows: 24,
                    state: 'running',
                    createdAt: 1,
                },
            };
        });
        const close = vi.spyOn(base, 'closeTerminal').mockResolvedValue();
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        await vi.waitFor(() => expect(document.querySelector('[role="dialog"] [data-terminal]')).not.toBeNull());
        await press(
            [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')].find(
                item => item.getAttribute('aria-label') === 'Close'
            )
        );
        expect(close).not.toHaveBeenCalled();
        await vi.waitFor(() =>
            expect(toasts.queue.add).toHaveBeenCalledWith(expect.objectContaining({ initialValue: null }))
        );
    });

    it('opens recent update output without expanding the provider card', async () => {
        await start(
            withAgent('codex', agent => {
                agent.canUpdate = true;
                agent.maintenance = { state: 'running', action: 'update', log: 'first line\nsecond line' };
            })
        );
        expect(card('Codex').textContent).not.toContain('first line');
        await press(button(card('Codex'), 'Updating'));
        await vi.waitFor(() => expect(document.body.textContent).toContain('first line\nsecond line'));
    });

    it('offers manual instructions when the release is unknown', async () => {
        await start(
            withAgent('codex', agent => {
                agent.canUpdate = false;
                agent.release = { state: 'unknown' };
                agent.updateGuide = 'https://example.org/update';
            })
        );
        expect(button(card('Codex'), 'Update instructions')?.getAttribute('href')).toBe('https://example.org/update');
        expect(button(card('Codex'), 'Update available')).toBeUndefined();
    });

    it('says nothing of updates on a provider that is turned off', async () => {
        await start(
            withAgent('codex', agent => {
                agent.enabled = false;
                agent.canUpdate = false;
                agent.release = { state: 'unknown' };
                agent.updateGuide = 'https://example.org/update';
            })
        );
        expect(button(card('Codex'), 'Update instructions')).toBeUndefined();
        expect(button(card('Codex'), 'Check for updates')).toBeUndefined();
        expect(card('Codex').textContent).not.toContain('Could not check for updates');

        await start(
            withAgent('codex', agent => {
                agent.enabled = false;
                agent.canUpdate = true;
                agent.release = { state: 'available', latestVersion: '1.2.3' };
            })
        );
        expect(button(card('Codex'), 'Update available')).toBeUndefined();
        expect(button(card('Codex'), 'Update')).toBeUndefined();
    });

    it('keeps the cause of an unknown account without repeating the status', async () => {
        await start(
            withAgent('codex', agent => {
                agent.signIn = {
                    status: 'unknown',
                    checkedAt: 1,
                    detail: 'Codex did not say who is signed in: the program ended before it answered',
                };
            })
        );
        expect(card('Codex').querySelector('[role=note]')?.textContent).toContain(
            'The program ended before it answered'
        );
        expect(card('Codex').textContent).not.toContain('Codex did not say who is signed in');
    });

    it('explains an account check timeout without repeating the account status', async () => {
        await start(
            withAgent('claude', agent => {
                agent.signIn = {
                    status: 'unknown',
                    checkedAt: 1,
                    detail: 'Claude Code did not say who is signed in in time',
                };
            })
        );
        expect(card('Claude Code').querySelector('[role=note]')?.textContent).toBe('The sign-in check timed out');
    });

    it('shows a note, and no usage or sign-in, for a program that is not installed', async () => {
        await start(
            withAgent('cursor', agent => {
                agent.status = 'missing';
                agent.detail = 'Cursor is not installed: no `cursor-agent` command was found.';
                delete agent.signIn;
                delete agent.usage;
            })
        );

        const cursor = card('Cursor');

        expect(cursor.textContent).toContain('Not installed');
        expect(cursor.querySelector('[role=note]')).toBeNull();
        expect(cursor.querySelector('[role="progressbar"]')).toBeNull();
        expect(button(cursor, 'Sign in')).toBeUndefined();
        expect(switchOf(cursor, 'Use Cursor in Clowdy').disabled).toBe(false);
        expect(button(cursor, 'Advanced')).toBeDefined();
    });
});

describe('the switch of a provider', () => {
    it.each(['disabled', 'missing', 'needs-runtime'] as const)(
        'hides settings but lets the user save a program path when %s',
        async state => {
            await start(
                withAgent('claude', agent => {
                    if (state === 'disabled') agent.enabled = false;
                    else agent.status = state;
                })
            );

            const claude = card('Claude Code');
            expect(claude.querySelector('[aria-label="Claude Code settings"]')).toBeNull();
            expect(permissionSelect(claude)).toBeNull();
            await press(button(claude, 'Advanced'));
            await vi.waitFor(() => expect(claude.querySelector('input[type="text"]')).not.toBeNull());
            // A provider that is off or missing has no permissions to choose.
            expect(permissionSelect(claude)).toBeNull();
            const field = claude.querySelector<HTMLInputElement>('input[type="text"]')!;
            await act(async () => {
                field.focus();
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '/opt/claude');
                field.dispatchEvent(new Event('input', { bubbles: true }));
                field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            });
            await vi.waitFor(() =>
                expect(store.agents.find(agent => agent.id === 'claude')?.overrides?.path).toBe('/opt/claude')
            );
        }
    );

    it('shows settings again when a provider is turned back on', async () => {
        await start(
            withAgent('claude', agent => {
                agent.enabled = false;
            })
        );
        expect(card('Claude Code').querySelector('[aria-label="Claude Code settings"]')).toBeNull();
        await press(switchOf(card('Claude Code'), 'Use Claude Code in Clowdy'));
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'claude')?.enabled).toBe(true));
        await draw();
        expect(switchOf(card('Claude Code'), 'Memory')).not.toBeNull();
    });

    it('turns it off through the daemon, and then its usage is gone and the card says it is off', async () => {
        await start();

        const command = vi.spyOn(store, 'command');

        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'codex')?.enabled).toBe(false));
        await draw();

        expect(command).toHaveBeenCalledWith({ type: 'agent.update', id: 'codex', enabled: false });
        expect(card('Codex').querySelector('[role="progressbar"]')).toBeNull();
        expect(switchOf(card('Codex'), 'Use Codex in Clowdy').checked).toBe(false);
        // Who was signed in stays on the card, so turning it back on is a known thing.
        expect(card('Codex').textContent).toContain('dev@example.com');
    });

    it('tells the person when the daemon refuses, and the switch stays as it was', async () => {
        const refused = {
            ok: false,
            requestId: 'r',
            error: { code: 'invalid', message: 'Memory cannot be changed while a run uses it.' },
        } as const;

        await start(overrideTransport(transport, { command: async () => refused }));
        await press(switchOf(card('Claude Code'), 'Memory'));
        await vi.waitFor(() =>
            expect(toasts.error).toHaveBeenCalledWith({ message: 'Memory cannot be changed while a run uses it.' })
        );
        await draw();

        expect(switchOf(card('Claude Code'), 'Memory').checked).toBe(false);
        expect(card('Claude Code').querySelector('[aria-busy="true"]')).toBeNull();
    });

    it('leaves shared delegation and suggestion controls to global settings', async () => {
        await start();
        expect(card('Claude Code').querySelector('[aria-label="Suggest next messages"]')).toBeNull();
        expect(card('Claude Code').querySelector('[aria-label="Enable sub-agents"]')).toBeNull();
    });

    it.each([
        ['Claude Code', 'claude', 'Memory', 'memory'],
        ['Codex', 'codex', 'Use native computer use', 'nativeComputerUse'],
    ])('sends a provider setting by its id and shows the new value for %s', async (name, id, label, settingId) => {
        await start();

        const command = vi.spyOn(store, 'command');

        expect(switchOf(card(name), label).checked).toBe(false);
        await press(switchOf(card(name), label));
        await vi.waitFor(() =>
            expect(
                store.agents.find(agent => agent.id === id)?.settings?.find(setting => setting.id === settingId)?.value
            ).toBe(true)
        );
        await draw();

        expect(command).toHaveBeenCalledWith({ type: 'agent.update', id, settings: { [settingId]: true } });
        expect(switchOf(card(name), label).checked).toBe(true);
    });
});

describe('provider advanced settings', () => {
    it.each(['Claude Code', 'Codex', 'Cursor'])('has no permission picker for %s', async name => {
        await start();
        await press(button(card(name), 'Advanced'));
        await vi.waitFor(() => expect(card(name).querySelector('textarea')).not.toBeNull());
        expect(permissionSelect(card(name))).toBeNull();
    });
});

describe('signing in', () => {
    const signedOut = () =>
        withAgent('codex', agent => {
            agent.signIn = { status: 'signed-out', checkedAt: Date.now() };
            delete agent.usage;
        });

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('offers Sign in when nobody is, and Sign in again when somebody is', async () => {
        await start(signedOut());

        expect(card('Codex').textContent).toContain('Not signed in');
        expect(button(card('Codex'), 'Sign in')).toBeDefined();
        expect(button(card('Claude Code'), 'Sign in again')).toBeDefined();
        expect(button(card('Claude Code'), 'Sign in')).toBeUndefined();
    });

    it("follows the daemon's sign-in on a plate with Open page next to its heading, then shows the account", async () => {
        await start(signedOut());
        await press(button(card('Codex'), 'Sign in'));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'codex')?.signInSession?.step).toBe('waiting')
        );
        await draw();

        const codex = card('Codex');
        const open = button(codex, 'Open page') as HTMLAnchorElement;

        expect(codex.textContent).toContain('Continue in your browser');
        expect(button(codex, 'Copy link')).toBeUndefined();
        expect(open.getAttribute('href')).toContain('https://auth.openai.com/oauth/authorize');
        expect(open.getAttribute('target')).toBe('_blank');
        expect(button(codex, 'Cancel')).toBeUndefined();
        expect(button(codex, 'Sign in')).toBeUndefined();
        expect(button(codex, 'Refresh usage')).toBeUndefined();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(5000);
        });
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'codex')?.signIn?.status).toBe('signed-in')
        );
        await draw();

        expect(card('Codex').textContent).toContain('dev@example.com');
        expect(button(card('Codex'), 'Sign in again')).toBeDefined();
    });

    it('shows why a sign-in failed, and offers it again', async () => {
        await start(
            withAgent('codex', agent => {
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
                agent.signInSession = {
                    step: 'failed',
                    startedAt: 1,
                    message: 'codex login ended without signing in.',
                };
            })
        );

        expect(card('Codex').textContent).toContain('codex login ended without signing in.');
        expect(button(card('Codex'), 'Sign in')).toBeDefined();
    });

    it('shows a one-time code to enter on the page when the sign-in has one', async () => {
        await start(
            withAgent('codex', agent => {
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
                agent.signInSession = {
                    step: 'waiting',
                    startedAt: Date.now(),
                    url: 'https://auth.openai.com/codex/device',
                    code: 'ABCD-1234',
                };
            })
        );

        expect(card('Codex').textContent).toContain('Enter this code on the page');
        expect(card('Codex').textContent).toContain('ABCD-1234');
    });

    it('can only copy a link that is not https, because the app opens nothing else', async () => {
        await start(
            withAgent('codex', agent => {
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
                agent.signInSession = {
                    step: 'waiting',
                    startedAt: Date.now(),
                    url: 'http://localhost:1455/auth/callback',
                };
            })
        );

        expect(button(card('Codex'), 'Copy link')).toBeDefined();
        expect(button(card('Codex'), 'Open page')).toBeUndefined();
    });

    it("shows the vendor's command when the daemon cannot run the sign-in", async () => {
        await start(
            withAgent('cursor', agent => {
                agent.canSignIn = false;
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
            })
        );

        expect(button(card('Cursor'), 'Sign in')).toBeUndefined();
        expect(card('Cursor').textContent).toContain('Run cursor-agent login in a terminal');
        expect(card('Cursor').querySelector('code')?.textContent).toBe('cursor-agent login');
    });
});

describe('signing in with a code pasted back', () => {
    const SECRET = 'good-SECRET-0123456789';
    const waitingForCode = () =>
        withAgent('claude', agent => {
            agent.signIn = { status: 'signed-out', checkedAt: 1 };
            agent.signInSession = {
                step: 'waiting',
                startedAt: Date.now(),
                url: 'https://claude.ai/oauth/authorize?id=abc',
                pasteCode: { hint: 'the code the page shows' },
            };
        });
    const field = () =>
        card('Claude Code').querySelector<HTMLInputElement>('input[aria-label="Paste the code the page shows"]')!;
    const type = (input: HTMLInputElement, value: string) =>
        act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });

    it('shows a box for the code beside the link, and no box for a sign-in that waits for none', async () => {
        await start(waitingForCode());

        expect(field()).not.toBeNull();
        expect(card('Claude Code').textContent).toContain('Sign in on the page, then paste what it shows');
        expect(button(card('Claude Code'), 'Open page')).toBeDefined();
        expect(button(card('Claude Code'), 'Cancel')).toBeUndefined();
        // Nothing to submit until something is pasted.
        expect((button(card('Claude Code'), 'Submit code') as HTMLButtonElement).disabled).toBe(true);

        await start(
            withAgent('codex', agent => {
                agent.signInSession = {
                    step: 'waiting',
                    startedAt: Date.now(),
                    url: 'https://auth.openai.com/x',
                    code: 'ABCD-1234',
                };
            })
        );

        expect(card('Codex').querySelector('input[aria-label^="Paste"]')).toBeNull();
        expect(button(card('Codex'), 'Submit code')).toBeUndefined();
    });

    it('sends what was pasted to the daemon as one command, and empties the box at once', async () => {
        const base = waitingForCode();
        const send = vi.spyOn(base, 'command');

        await start(base);
        await type(field(), `  ${SECRET}  `);

        expect(field().value).toBe(`  ${SECRET}  `);
        expect((button(card('Claude Code'), 'Submit code') as HTMLButtonElement).disabled).toBe(false);

        await press(button(card('Claude Code'), 'Submit code'));

        const sent = send.mock.calls.filter(([command]) => command.type === 'agent.submitSignInCode');

        expect(sent).toHaveLength(1);
        expect(sent[0]![0]).toMatchObject({ type: 'agent.submitSignInCode', id: 'claude', code: SECRET });
        expect(field().value).toBe('');
        expect(card('Claude Code').textContent).not.toContain(SECRET);
    });

    it('says the code was sent while the program goes on, and leaves the box for another one', async () => {
        await start(waitingForCode());
        await type(field(), SECRET);
        await press(button(card('Claude Code'), 'Submit code'));
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'claude')?.signInSession?.pasteCode?.sent).toBe(true)
        );
        await draw();

        expect(card('Claude Code').textContent).toContain('Code sent, waiting for Claude Code to finish');
        expect(field()).not.toBeNull();
        expect(card('Claude Code').textContent).not.toContain(SECRET);
    });

    it('shows what the program said about a code it did not take, under the box', async () => {
        await start(
            withAgent('claude', agent => {
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
                agent.signInSession = {
                    step: 'waiting',
                    startedAt: Date.now(),
                    url: 'https://claude.ai/oauth/authorize?id=abc',
                    pasteCode: {
                        hint: 'the code the page shows',
                        sent: true,
                        reply: "That doesn't look like the full code. Copy all of it, including the # in the middle.",
                    },
                };
            })
        );

        expect(card('Claude Code').textContent).toContain('Code sent, waiting for Claude Code to finish');
        expect(card('Claude Code').textContent).toContain("That doesn't look like the full code.");
        expect(field()).not.toBeNull();
    });

    it('submits with Enter, and a refusal is a toast that does not repeat the code', async () => {
        const base = waitingForCode();

        vi.spyOn(base, 'command').mockImplementation(async command => ({
            ok: false,
            requestId: 'r1',
            error: { code: 'invalid', message: `Claude Code is not waiting for a code (${command.type})` },
        }));
        await start(base);
        await type(field(), SECRET);
        await act(async () => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            await new Promise(resolve => requestAnimationFrame(() => resolve(undefined)));
        });

        expect(toasts.error).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(toasts.error.mock.calls)).not.toContain(SECRET);
        expect(field().value).toBe('');
    });
});

describe('signing in in a terminal', () => {
    const noLogin = () =>
        withAgent('cursor', agent => {
            agent.canSignIn = false;
            agent.canSignInInTerminal = true;
            agent.signIn = { status: 'signed-out', checkedAt: 1 };
        });
    const terminalDialog = () => document.querySelector<HTMLElement>('[data-modal="provider-terminal-cursor"]');
    const terminalHost = () => terminalDialog()?.querySelector('[data-terminal]') ?? null;

    it('offers Sign in in terminal in place of the command to run by hand', async () => {
        await start(noLogin());

        expect(button(card('Cursor'), 'Sign in in terminal')).toBeDefined();
        expect(button(card('Cursor'), 'Sign in')).toBeUndefined();
        expect(card('Cursor').textContent).not.toContain('in a terminal');
    });

    it('opens the terminal of the daemon this page shows, in a dialog, and reads the sign-in again when it ends', async () => {
        const base = noLogin();
        const open = vi.spyOn(base, 'createSignInTerminal');
        const send = vi.spyOn(base, 'command');

        await start(base);
        await press(button(card('Cursor'), 'Sign in in terminal'));
        await vi.waitFor(() => expect(terminalHost()).not.toBeNull());

        expect(open).toHaveBeenCalledWith('cursor', { cols: 80, rows: 24 });
        expect(terminalDialog()?.textContent).toContain('Finish signing in to Cursor in the terminal');
        expect(button(terminalDialog()!, 'Cancel')).toBeDefined();
        // The terminal is the card's: no second button while it runs.
        expect(button(card('Cursor'), 'Sign in in terminal')).toBeUndefined();

        const refreshes = () => send.mock.calls.filter(([command]) => command.type === 'agents.refresh').length;
        const before = refreshes();
        const session = [...terminalsStoreOf(store.transport).signIns.values()][0]!;

        // The command ended: the shell it replaced is gone.
        act(() => session.update({ state: 'exited', exitCode: 0 }));
        await draw();
        await vi.waitFor(() => expect(refreshes()).toBe(before + 1));

        expect(terminalDialog()?.textContent).toContain('The sign-in ended');
        expect(button(terminalDialog()!, 'Close')).toBeDefined();

        await draw();

        // Drawn again, the page does not read twice.
        expect(refreshes()).toBe(before + 1);

        await press(
            [...terminalDialog()!.querySelectorAll('button')].find(item => item.textContent?.trim() === 'Close')
        );
        await draw();

        await vi.waitFor(() => expect(terminalHost()).toBeNull());

        expect(button(card('Cursor'), 'Sign in in terminal')).toBeDefined();
    });

    it('ends the terminal, and the login with it, when Cancel is pressed', async () => {
        const base = noLogin();
        const close = vi.spyOn(base, 'closeTerminal');

        await start(base);
        await press(button(card('Cursor'), 'Sign in in terminal'));
        await vi.waitFor(() => expect(terminalHost()).not.toBeNull());

        const id = [...terminalsStoreOf(store.transport).signIns.values()][0]!.id;

        await press(button(terminalDialog()!, 'Cancel'));
        await vi.waitFor(() => expect(close).toHaveBeenCalledWith(id));
        await draw();

        expect(terminalHost()).toBeNull();
    });

    it('says why when the terminal could not be started, and shows no panel', async () => {
        const base = noLogin();

        vi.spyOn(base, 'createSignInTerminal').mockRejectedValue(new Error('This machine already runs 16 terminals'));
        await start(base);
        await press(button(card('Cursor'), 'Sign in in terminal'));

        expect(toasts.error).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'This machine already runs 16 terminals' })
        );
        expect(terminalHost()).toBeNull();
        expect(button(card('Cursor'), 'Sign in in terminal')).toBeDefined();
    });
});

describe('the usage', () => {
    it('counts the time to reset down while the page is open, and stops its clock when it closes', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });

        try {
            await start(new FixtureTransport());

            // The Session row ends with its time to reset, a few minutes under half an hour.
            const minutesLeft = () =>
                Number(/(\d+)m$/.exec([...card('Claude Code').querySelectorAll('li')][0]!.textContent!)![1]);
            const before = minutesLeft();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(2 * 60_000);
            });

            expect(minutesLeft()).toBe(before - 2);

            act(() => reactRoot.unmount());
            reactRoot = createRoot(container);

            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });

    it('turns a bar to the warning tone from 80% and to the danger tone from 90%, as the window header does', async () => {
        await start(
            withAgent('claude', agent => {
                agent.usage!.windows = [
                    { id: 'a', label: 'A', usedPercent: 79 },
                    { id: 'b', label: 'B', usedPercent: 80 },
                    { id: 'c', label: 'C', usedPercent: 89 },
                    { id: 'd', label: 'D', usedPercent: 90 },
                ];
            })
        );

        const tones = [...card('Claude Code').querySelectorAll('[role="progressbar"]')].map(bar =>
            bar.getAttribute('data-tone')
        );

        expect(tones).toEqual(['primary', 'warning', 'warning', 'danger']);
    });

    it('asks for the agents every minute while the page is open, and no longer once it is closed', async () => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });

        try {
            const getAgents = vi.fn<() => Promise<AgentInfo[]>>(() => transport.getAgents());

            await start(overrideTransport(transport, { getAgents }));

            const asked = getAgents.mock.calls.length;

            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000);
            });

            expect(getAgents.mock.calls.length).toBe(asked + 1);

            act(() => reactRoot.unmount());
            reactRoot = createRoot(container);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(5 * 60_000);
            });

            expect(getAgents.mock.calls.length).toBe(asked + 1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('hides empty usage and shows the last reading when a new one failed', async () => {
        await start(
            withAgent('codex', agent => {
                agent.usage = {
                    state: 'unavailable',
                    windows: [],
                    detail: 'Signed in with an API key: there are no plan limits.',
                };
            })
        );

        expect(card('Codex').querySelector('section[aria-label="Usage"]')).toBeNull();
        expect(card('Codex').querySelector('[role="progressbar"]')).toBeNull();

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        store.dispose();
        await start(
            withAgent('claude', agent => {
                agent.usage = { ...agent.usage!, state: 'error', detail: 'The usage endpoint answered 429.' };
            })
        );

        expect(card('Claude Code').querySelectorAll('[role="progressbar"]')).toHaveLength(3);
        expect(card('Claude Code').textContent).not.toContain('The usage endpoint answered 429.');
        expect(card('Claude Code').querySelector('[data-stale]')).toBeNull();
    });

    it('hides usage when no limits are available', async () => {
        await start(
            withAgent('codex', agent => {
                agent.signIn = { status: 'signed-out', checkedAt: 1 };
                agent.usage = { state: 'unavailable', windows: [] };
            })
        );

        expect(card('Codex').querySelector('section[aria-label="Usage"]')).toBeNull();
    });
});

describe('before and without the agents', () => {
    it('says the agents could not be loaded, and tries again', async () => {
        const getAgents = vi.fn<() => Promise<AgentInfo[]>>().mockRejectedValue(new Error('offline'));

        await start(overrideTransport(transport, { getAgents }));

        expect(container.textContent).toContain('The agents could not be loaded.');
        expect(container.textContent).toContain('offline');

        getAgents.mockResolvedValue(await transport.getAgents());
        await press(button(container, 'Try again'));
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await draw();

        expect(card('Codex')).not.toBeNull();
    });

    it('keeps the cards and says they may be out of date when a later read fails', async () => {
        const getAgents = vi.fn<() => Promise<AgentInfo[]>>();

        getAgents.mockResolvedValue(await transport.getAgents());
        await start(overrideTransport(transport, { getAgents }));
        getAgents.mockRejectedValue(new Error('offline'));
        await act(async () => {
            await store.refreshAgents();
        });
        await draw();

        expect(card('Codex')).not.toBeNull();
        expect(container.textContent).toContain('could not be read again');
        expect(container.textContent).toContain('offline');

        getAgents.mockResolvedValue(await transport.getAgents());
        await press(button(container, 'Try again'));
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
        await draw();

        expect(container.textContent).not.toContain('could not be read again');
    });

    it('asks the daemon again when the page opens, so what lapsed while it was closed is gone', async () => {
        const data = createFixtureData();
        const codex = data.agents.find(agent => agent.id === 'codex')!;

        codex.signInSession = { step: 'failed', startedAt: 1, message: 'codex login ended without signing in.' };
        store = new RootStore(new FixtureTransport({ data }), { storage });
        await store.load();
        await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));

        expect(store.agents.find(agent => agent.id === 'codex')?.signInSession?.step).toBe('failed');

        // The daemon lets a finished sign-in lapse and does not announce it.
        delete codex.signInSession;
        await draw();
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'codex')?.signInSession).toBeUndefined());
        await draw();

        expect(card('Codex').textContent).not.toContain('codex login ended without signing in.');
    });

    it('offers a custom agent when the daemon lists no agents', async () => {
        await start(overrideTransport(transport, { getAgents: async () => [] }));

        await press(switchOf(card('Custom'), 'Use Custom in Clowdy'));
        expect(button(card('Custom'), 'Save')).toBeDefined();
    });
});

describe('the advanced settings', () => {
    it('starts from the program and the environment the person saved', async () => {
        await start(
            withAgent('claude', agent => {
                agent.overrides = {
                    path: '/opt/claude/bin/claude',
                    env: { HTTPS_PROXY: 'http://proxy:3128', TZ: 'UTC' },
                };
            })
        );
        await press(button(card('Claude Code'), 'Advanced'));
        await vi.waitFor(() => expect(card('Claude Code').querySelector('textarea')).not.toBeNull());

        expect(card('Claude Code').querySelector('textarea')!.value).toBe('HTTPS_PROXY=http://proxy:3128\nTZ=UTC');
        expect(card('Claude Code').querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe(
            '/opt/claude/bin/claude'
        );
        expect(button(card('Claude Code'), 'Reset')!.hasAttribute('disabled')).toBe(false);
    });

    it('keeps the program path and the environment out of sight until asked, and checks the environment before it sends it', async () => {
        await start();

        const claude = card('Claude Code');

        expect(claude.querySelector('textarea')).toBeNull();

        await press(button(claude, 'Advanced'));
        await vi.waitFor(() => expect(card('Claude Code').querySelector('textarea')).not.toBeNull());

        const area = card('Claude Code').querySelector('textarea')!;
        const type = async (text: string) =>
            act(async () => {
                Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
                area.dispatchEvent(new Event('input', { bubbles: true }));
            });
        const command = vi.spyOn(store, 'command');

        // The program Clowdy found is the box's placeholder, and there is nothing to reset.
        expect(card('Claude Code').querySelector<HTMLInputElement>('input[type="text"]')!.placeholder).toBe(
            '/Users/dev/.local/bin/claude'
        );
        expect(button(card('Claude Code'), 'Reset')!.hasAttribute('disabled')).toBe(true);
        // The variables box hints at what this provider most likely needs, and at the format when it does not say.
        expect(area.placeholder).toBe(
            'ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic\nANTHROPIC_AUTH_TOKEN=your-key'
        );
        await press(button(card('Codex'), 'Advanced'));
        await vi.waitFor(() => expect(card('Codex').querySelector('textarea')).not.toBeNull());
        expect(card('Codex').querySelector('textarea')!.placeholder).toBe('KEY=VALUE\nANOTHER_KEY=VALUE');

        await type('nonsense');

        expect(card('Claude Code').textContent).toContain('Line 1 is not KEY=VALUE');
        expect(button(card('Claude Code'), 'Save')!.hasAttribute('disabled')).toBe(true);

        await type('HTTPS_PROXY=http://proxy:3128');
        await press(button(card('Claude Code'), 'Save'));

        expect(command).toHaveBeenCalledWith({
            type: 'agent.update',
            id: 'claude',
            env: { HTTPS_PROXY: 'http://proxy:3128' },
        });
    });

    /** Types `text` into the environment box as a person does. */
    const typeEnv = (text: string) =>
        act(async () => {
            const area = card('Claude Code').querySelector('textarea')!;

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
            area.dispatchEvent(new Event('input', { bubbles: true }));
        });
    const openAdvanced = async () => {
        await press(button(card('Claude Code'), 'Advanced'));
        await vi.waitFor(() => expect(card('Claude Code').querySelector('textarea')).not.toBeNull());
    };

    it('shows what the daemon saved after a save, and has nothing left to save', async () => {
        await start();
        await openAdvanced();
        await typeEnv('TZ=UTC\n# the proxy\nHTTPS_PROXY=http://proxy:3128');

        const save = () => button(card('Claude Code'), 'Save')!;

        expect(save().hasAttribute('disabled')).toBe(false);

        await press(save());
        await vi.waitFor(() =>
            expect(store.agents.find(agent => agent.id === 'claude')?.overrides?.env).toEqual({
                TZ: 'UTC',
                HTTPS_PROXY: 'http://proxy:3128',
            })
        );
        await draw();

        expect(card('Claude Code').querySelector('textarea')!.value).toBe('HTTPS_PROXY=http://proxy:3128\nTZ=UTC');
        expect(save().hasAttribute('disabled')).toBe(true);
    });

    it('replaces the saved environment with an empty one when the box is emptied', async () => {
        await start(
            withAgent('claude', agent => {
                agent.overrides = { env: { TZ: 'UTC' } };
            })
        );
        await openAdvanced();
        await typeEnv('');

        const command = vi.spyOn(store, 'command');

        await press(button(card('Claude Code'), 'Save'));

        expect(command).toHaveBeenCalledWith({ type: 'agent.update', id: 'claude', env: {} });
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'claude')?.overrides?.env).toEqual({}));
    });

    it('follows a change made elsewhere while the box is untouched, and keeps what the person is typing', async () => {
        await start();
        await openAdvanced();

        const elsewhere = (env: Record<string, string>) =>
            act(async () => {
                await transport.command({ type: 'agent.update', id: 'claude', env });
                await vi.waitFor(() =>
                    expect(store.agents.find(agent => agent.id === 'claude')?.overrides?.env).toEqual(env)
                );
            });

        await elsewhere({ TZ: 'UTC' });
        await draw();

        expect(card('Claude Code').querySelector('textarea')!.value).toBe('TZ=UTC');

        await typeEnv('TZ=UTC\nMINE=1');
        await elsewhere({ TZ: 'CET' });
        await draw();

        expect(card('Claude Code').querySelector('textarea')!.value).toBe('TZ=UTC\nMINE=1');
    });

    it('saves the program on Enter or blur, puts the box back on Escape, and goes back to looking on Reset', async () => {
        await start();
        await openAdvanced();

        const field = () => card('Claude Code').querySelector<HTMLInputElement>('input[type="text"]')!;
        const savedPath = () => store.agents.find(agent => agent.id === 'claude')?.overrides?.path;
        const type = (text: string) =>
            act(async () => {
                field().focus();
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text);
                field().dispatchEvent(new Event('input', { bubbles: true }));
            });
        const key = (name: string) =>
            act(async () => field().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })));

        expect(button(card('Claude Code'), 'Use it')).toBeUndefined();

        await type('/opt/escaped');
        await key('Escape');

        expect(field().value).toBe('');

        await type('/opt/claude');
        await key('Enter');
        await vi.waitFor(() => expect(savedPath()).toBe('/opt/claude'));
        await draw();

        expect(field().value).toBe('/opt/claude');

        await type('/opt/other');
        await act(async () => field().blur());
        await vi.waitFor(() => expect(savedPath()).toBe('/opt/other'));

        await press(button(card('Claude Code'), 'Reset'));
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'claude')?.overrides).toBeUndefined());
        await draw();

        expect(field().value).toBe('');
        expect(field().placeholder).toBe('/Users/dev/.local/bin/claude');
        expect(button(card('Claude Code'), 'Reset')!.hasAttribute('disabled')).toBe(true);
    });

    it('goes back to looking when the box is emptied and left', async () => {
        await start(
            withAgent('claude', agent => {
                agent.overrides = { path: '/opt/claude' };
            })
        );
        await openAdvanced();

        const field = () => card('Claude Code').querySelector<HTMLInputElement>('input[type="text"]')!;

        await act(async () => {
            field().focus();
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), '  ');
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => field().blur());
        await vi.waitFor(() => expect(store.agents.find(agent => agent.id === 'claude')?.overrides).toBeUndefined());
    });

    it('drops a path that was typed and not saved on Reset, without asking the daemon', async () => {
        await start();
        await press(button(card('Claude Code'), 'Advanced'));
        await vi.waitFor(() => expect(card('Claude Code').querySelector('textarea')).not.toBeNull());

        const field = () => card('Claude Code').querySelector<HTMLInputElement>('input[type="text"]')!;
        const command = vi.spyOn(store, 'command');

        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), '/tmp/other');
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
        await press(button(card('Claude Code'), 'Reset'));

        expect(field().value).toBe('');
        expect(command).not.toHaveBeenCalled();
    });
});

describe('Node.js for the clients npm installs', () => {
    /** Codex and Cursor both wait for a Node.js: `Codex` needs none in particular, `Cursor` stands in for a client with a minimum. */
    const waiting = (state: 'missing' | 'old' = 'missing') =>
        new FixtureTransport({
            data: (() => {
                const data = createFixtureData();

                for (const [id, node] of [
                    ['codex', { state, canInstall: true }],
                    [
                        'cursor',
                        { state, required: '22.19.0', canInstall: true, ...(state === 'old' && { found: '18.19.1' }) },
                    ],
                ] as const) {
                    const agent = data.agents.find(candidate => candidate.id === id)!;

                    agent.status = 'missing';
                    agent.canInstall = true;
                    agent.node = node;
                    delete agent.path;
                }

                return data;
            })(),
        });

    it('does not offer to install Node.js or block a provider install', async () => {
        await start(waiting('old'));
        expect(button(container, 'Install Node.js')).toBeUndefined();
        expect(switchOf(card('Cursor'), 'Use Cursor in Clowdy').disabled).toBe(false);
        await press(switchOf(card('Cursor'), 'Use Cursor in Clowdy'));
        expect(button(document.querySelector('[role="dialog"]')!, 'Install')!.hasAttribute('disabled')).toBe(false);
        expect(container.textContent).not.toContain('Needs Node.js');
    });

    it('has no notice where no client waits for a Node.js', async () => {
        await start();

        expect(button(container, 'Install Node.js')).toBeUndefined();
        expect(container.textContent).not.toContain('Node.js');
    });
});

describe('install and update operations', () => {
    const modal = (id: string) => document.querySelector(`[data-modal="provider-update-${id}"]`);
    /** A fixture with its data at hand, so a test can say what the daemon reports and when. */
    function fixture(id: string, change: (agent: AgentInfo) => void) {
        const data = createFixtureData();
        const agent = data.agents.find(candidate => candidate.id === id)!;

        change(agent);

        return { agent, base: new FixtureTransport({ data }) };
    }
    const updatable = (change: (agent: AgentInfo) => void = () => undefined) =>
        fixture('codex', agent => {
            agent.canUpdate = true;
            agent.updateCommand = 'codex update';
            agent.release = { state: 'available', latestVersion: '0.172.0' };
            change(agent);
        });
    /** A transport whose `agent.maintain` waits for `release()`, then runs on `base`, then `after`: the window of an operation can be looked at before the daemon takes the command. */
    function held(base: FixtureTransport, after?: (action: 'install' | 'update') => void) {
        let release = () => {};
        const gate = new Promise<void>(resolve => (release = resolve));
        const transport = overrideTransport(base, {
            command: async input => {
                if (input.type !== 'agent.maintain') return base.command(input);
                await gate;
                const result = await base.command(input);

                after?.(input.action);

                return result;
            },
        });

        return { transport, release };
    }
    const maintenanceOf = (id: string) => store.agents.find(agent => agent.id === id)?.maintenance;

    it('does not take the result of an earlier update for its own, and closes with the version once its own ends', async () => {
        const { agent, base } = updatable(codex => {
            codex.maintenance = { state: 'done', action: 'update', message: 'Updated from 0.100.0 to 0.166.0' };
        });
        const { transport, release } = held(base);
        await start(transport);
        await press(button(card('Codex'), 'Update available'));
        // The agents are fetched as new objects, so the old result looks new until the daemon has taken the command.
        await act(async () => store.refreshAgents());
        await draw();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(modal('codex')).not.toBeNull();
        expect(modal('codex')?.textContent).not.toContain('Updated from 0.100.0 to 0.166.0');
        expect(modal('codex')?.querySelector('[aria-hidden="true"]')).not.toBeNull();
        expect(agent.maintenance?.state).toBe('done');
        await act(async () => release());
        await vi.waitFor(() => expect(maintenanceOf('codex')?.message).toBe('Updated from 0.166.0 to 0.172.0'));
        await draw();
        expect(toasts.success).toHaveBeenCalledTimes(1);
        expect(toasts.success).toHaveBeenCalledWith({ title: 'Codex', message: 'Updated from 0.166.0 to 0.172.0' });
        await vi.waitFor(() => expect(modal('codex')).toBeNull());
    });

    it('keeps the window open with the failure, and the next attempt does not show it', async () => {
        const { agent, base } = updatable();
        let fail = true;
        const { transport, release } = held(base, action => {
            if (fail) agent.maintenance = { state: 'failed', action, message: 'Error: EACCES' };
        });
        await start(transport);
        await press(button(card('Codex'), 'Update available'));
        await act(async () => release());
        await vi.waitFor(() => expect(maintenanceOf('codex')?.state).toBe('failed'));
        await draw();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(modal('codex')).not.toBeNull();
        expect(modal('codex')?.textContent).toContain('Error: EACCES');
        expect(modal('codex')?.textContent).not.toContain('Updating…');
        expect(card('Codex').textContent).toContain('Error: EACCES');

        fail = false;
        await press(button(card('Codex'), 'Update available'));
        await draw();
        expect(modal('codex')?.textContent).not.toContain('Error: EACCES');
        await vi.waitFor(() => expect(maintenanceOf('codex')?.state).toBe('done'));
        await draw();
        expect(toasts.success).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => expect(modal('codex')).toBeNull());
    });

    it('starts an operation once when the button is pressed twice', async () => {
        const { base } = updatable();
        const { transport, release } = held(base);
        await start(transport);
        const command = vi.spyOn(transport, 'command');
        const update = button(card('Codex'), 'Update available')!;
        await act(async () => {
            update.click();
            update.click();
        });
        await act(async () => release());
        await vi.waitFor(() => expect(maintenanceOf('codex')?.state).toBe('done'));
        await draw();
        expect(command.mock.calls.filter(([input]) => input.type === 'agent.maintain')).toHaveLength(1);
        expect(toasts.success).toHaveBeenCalledTimes(1);
    });

    it('lets the output of a failed operation be opened again after its window was closed', async () => {
        const { base } = updatable(codex => {
            codex.maintenance = { state: 'failed', action: 'update', message: 'Error: EACCES', log: 'rename failed' };
        });
        await start(base);
        expect(modal('codex')).toBeNull();
        await press(button(card('Codex'), 'Show output'));
        await vi.waitFor(() => expect(modal('codex')).not.toBeNull());
        expect(modal('codex')?.textContent).toContain('Update Codex');
        expect(modal('codex')?.textContent).toContain('rename failed');
        expect(modal('codex')?.textContent).toContain('Error: EACCES');
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('closes with a toast when an operation it opened from the running status ends', async () => {
        const { agent, base } = updatable(codex => {
            codex.maintenance = { state: 'running', action: 'update', log: 'Downloading' };
        });
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        expect(modal('codex')).not.toBeNull();
        agent.maintenance = { state: 'done', action: 'update', message: 'Updated from 0.166.0 to 0.172.0' };
        await act(async () => store.refreshAgents());
        await draw();
        expect(toasts.success).toHaveBeenCalledWith({ title: 'Codex', message: 'Updated from 0.166.0 to 0.172.0' });
        await vi.waitFor(() => expect(modal('codex')).toBeNull());
    });

    it('reports a background failure after the providers page unmounts', async () => {
        const { agent, base } = updatable(codex => {
            codex.maintenance = { state: 'running', action: 'update', log: 'Downloading' };
        });
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        await act(async () => reactRoot.render(<></>));
        expect(toasts.queue.add).toHaveBeenCalledWith(expect.objectContaining({ initialValue: null }));
        agent.maintenance = { state: 'failed', action: 'update', message: 'Update failed' };
        await act(async () => store.refreshAgents());
        expect(toasts.queue.close).toHaveBeenCalledWith('progress');
        expect(toasts.error).toHaveBeenCalledWith({ title: 'Codex', message: 'Update failed' });
    });

    it('stops watching and says so when the daemon no longer knows the operation', async () => {
        const { agent, base } = updatable(codex => {
            codex.maintenance = { state: 'running', action: 'update' };
        });
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        expect(modal('codex')).not.toBeNull();
        delete agent.maintenance;
        await act(async () => store.refreshAgents());
        await draw();
        expect(toasts.error).toHaveBeenCalledWith({ title: 'Codex', message: 'Update did not finish' });
        await vi.waitFor(() => expect(modal('codex')).toBeNull());
        expect(button(card('Codex'), 'Update available')).toBeDefined();
        expect(button(card('Codex'), 'Updating')).toBeUndefined();
    });

    it('removes the background notice and stops watching when the root is disposed', async () => {
        const { agent, base } = updatable(codex => {
            codex.maintenance = { state: 'running', action: 'update' };
        });
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        await act(async () => reactRoot.render(<></>));
        store.dispose();
        expect(toasts.queue.close).toHaveBeenCalledWith('progress');
        agent.maintenance = { state: 'done', action: 'update' };
        await act(async () => store.refreshAgents());
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('does not resume watching when the store is disposed during a pending start', async () => {
        const { agent, base } = updatable();
        let started = false;
        const { transport, release } = held(base, () => {
            started = true;
        });
        await start(transport);
        await press(button(card('Codex'), 'Update available'));
        await act(async () => reactRoot.render(<></>));
        store.dispose();
        await act(async () => release());
        await vi.waitFor(() => expect(started).toBe(true));
        agent.maintenance = { state: 'done', action: 'update' };
        await act(async () => store.refreshAgents());
        expect(toasts.queue.close).toHaveBeenCalledWith('progress');
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('reopens a pending start after remount and shows its failure', async () => {
        const { agent, base } = updatable();
        const { transport, release } = held(base, action => {
            agent.maintenance = { state: 'failed', action, message: 'Update failed', log: 'Failure output' };
        });
        await start(transport);
        await press(button(card('Codex'), 'Update available'));
        await act(async () => reactRoot.render(<></>));
        await draw();
        await press(button(card('Codex'), 'Updating'));
        await act(async () => release());
        await vi.waitFor(() => expect(maintenanceOf('codex')?.state).toBe('failed'));
        await draw();
        expect(modal('codex')?.textContent).toContain('Failure output');
        expect(modal('codex')?.textContent).toContain('Update failed');
    });

    it('removes the background notice when a hidden start is refused', async () => {
        const { base } = updatable();
        let release = () => {};
        const gate = new Promise<void>(resolve => (release = resolve));
        const refused = overrideTransport(base, {
            command: async input => {
                if (input.type !== 'agent.maintain') return base.command(input);
                await gate;
                return { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } };
            },
        });
        await start(refused);
        await press(button(card('Codex'), 'Update available'));
        await press(
            [...modal('codex')!.querySelectorAll<HTMLElement>('button')].find(
                item => item.getAttribute('aria-label') === 'Close'
            )
        );
        expect(toasts.queue.add).toHaveBeenCalledTimes(1);
        await act(async () => release());
        await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledWith({ message: 'Refused' }));
        expect(toasts.queue.close).toHaveBeenCalledWith('progress');
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('closes a reopened window when its start is refused after the page was shown again', async () => {
        const { base } = updatable();
        let release = () => {};
        const gate = new Promise<void>(resolve => (release = resolve));
        const refused = overrideTransport(base, {
            command: async input => {
                if (input.type !== 'agent.maintain') return base.command(input);
                await gate;
                return { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } };
            },
        });
        await start(refused);
        await press(button(card('Codex'), 'Update available'));
        await act(async () => reactRoot.render(<></>));
        await draw();
        await press(button(card('Codex'), 'Updating'));
        expect(modal('codex')).not.toBeNull();
        await act(async () => release());
        await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledWith({ message: 'Refused' }));
        await draw();
        await vi.waitFor(() => expect(modal('codex')).toBeNull());
        expect(button(card('Codex'), 'Update available')).toBeDefined();
        await press(button(card('Codex'), 'Update available'));
        expect(modal('codex')).not.toBeNull();
    });

    it('does not report a refusal after the root store is disposed', async () => {
        const { base } = updatable();
        let release = () => {};
        const gate = new Promise<void>(resolve => (release = resolve));
        const refused = overrideTransport(base, {
            command: async input => {
                if (input.type !== 'agent.maintain') return base.command(input);
                await gate;
                return { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } };
            },
        });
        await start(refused);
        await press(button(card('Codex'), 'Update available'));
        await act(async () => reactRoot.render(<></>));
        store.dispose();
        await act(async () => release());
        expect(toasts.queue.close).toHaveBeenCalledWith('progress');
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('reports a fast completion once after closing while the start is pending', async () => {
        const { base } = updatable();
        const { transport, release } = held(base);
        await start(transport);
        await press(button(card('Codex'), 'Update available'));
        await press(
            [...modal('codex')!.querySelectorAll<HTMLElement>('button')].find(
                item => item.getAttribute('aria-label') === 'Close'
            )
        );
        await act(async () => release());
        await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledTimes(1));
        expect(toasts.queue.close).toHaveBeenCalledWith('progress');
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('replaces the notice on each close and clears it on reopen', async () => {
        const { base } = updatable(codex => {
            codex.maintenance = { state: 'running', action: 'update' };
        });
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        for (let index = 0; index < 2; index++) {
            await press(
                [...modal('codex')!.querySelectorAll<HTMLElement>('button')].find(
                    item => item.getAttribute('aria-label') === 'Close'
                )
            );
            await vi.waitFor(() => expect(modal('codex')).toBeNull());
            await press(button(card('Codex'), 'Updating'));
            await vi.waitFor(() => expect(modal('codex')).not.toBeNull());
        }
        expect(toasts.queue.add).toHaveBeenCalledTimes(2);
        expect(toasts.queue.close).toHaveBeenCalledTimes(2);
    });

    it('reports each background provider independently', async () => {
        const data = createFixtureData();
        const codex = data.agents.find(agent => agent.id === 'codex')!;
        const cursor = data.agents.find(agent => agent.id === 'cursor')!;
        codex.maintenance = { state: 'running', action: 'update' };
        cursor.maintenance = { state: 'running', action: 'update' };
        toasts.queue.add.mockReturnValueOnce('codex-progress').mockReturnValueOnce('cursor-progress');
        await start(new FixtureTransport({ data }));
        await press(button(card('Codex'), 'Updating'));
        await press(
            [...modal('codex')!.querySelectorAll<HTMLElement>('button')].find(
                item => item.getAttribute('aria-label') === 'Close'
            )
        );
        await vi.waitFor(() => expect(modal('codex')).toBeNull());
        await press(button(card('Cursor'), 'Updating'));
        await press(
            [...modal('cursor')!.querySelectorAll<HTMLElement>('button')].find(
                item => item.getAttribute('aria-label') === 'Close'
            )
        );
        codex.maintenance = { state: 'done', action: 'update', message: 'Codex updated' };
        cursor.maintenance = { state: 'failed', action: 'update', message: 'Cursor failed' };
        await act(async () => store.refreshAgents());
        expect(toasts.queue.close.mock.calls.map(call => call[0])).toEqual(
            expect.arrayContaining(['codex-progress', 'cursor-progress'])
        );
        expect(toasts.success).toHaveBeenCalledWith({ title: 'Codex', message: 'Codex updated' });
        expect(toasts.error).toHaveBeenCalledWith({ title: 'Cursor', message: 'Cursor failed' });
    });

    it.each(['X', 'Escape', 'backdrop'] as const)('keeps the operation running when closed by %s', async method => {
        const { base } = updatable(codex => {
            codex.maintenance = { state: 'running', action: 'update' };
        });
        const close = vi.spyOn(base, 'closeTerminal');
        await start(base);
        await press(button(card('Codex'), 'Updating'));
        const overlay = modal('codex') as HTMLElement;
        await act(async () => {
            if (method === 'X') {
                const x = overlay.querySelector<HTMLElement>('[data-modal-close]')!;
                x.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
                x.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
            } else if (method === 'Escape') {
                overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            } else {
                overlay.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
                overlay.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
            }
        });
        await vi.waitFor(() =>
            expect(toasts.queue.add).toHaveBeenCalledWith(expect.objectContaining({ initialValue: null }))
        );
        expect(close).not.toHaveBeenCalled();
    });

    it('says the installed version when the daemon gives none', async () => {
        const { agent, base } = fixture('cursor', cursor => {
            cursor.status = 'missing';
            cursor.canInstall = true;
            delete cursor.path;
        });
        const { transport, release } = held(base, () => {
            agent.maintenance = { state: 'done', action: 'install' };
            agent.status = 'ready';
            agent.version = '2.1.325';
            agent.canInstall = false;
        });
        await start(transport);
        await press(switchOf(card('Cursor'), 'Use Cursor in Clowdy'));
        await press(button(document.querySelector('[role="dialog"]')!, 'Install'));
        expect(modal('cursor')?.textContent).toContain('Install Cursor');
        expect(modal('cursor')?.querySelector('[aria-hidden="true"]')).not.toBeNull();
        await act(async () => release());
        await vi.waitFor(() =>
            expect(store.agents.find(candidate => candidate.id === 'cursor')?.version).toBe('2.1.325')
        );
        await draw();
        expect(toasts.success).toHaveBeenCalledWith({ title: 'Cursor', message: 'Installed 2.1.325' });
    });
});

describe('the missing provider dialog', () => {
    const missing = () =>
        withAgent('codex', agent => {
            agent.status = 'missing';
            agent.canInstall = true;
            agent.installGuide = 'https://example.org/setup';
            delete agent.path;
            delete agent.signIn;
            delete agent.usage;
        });

    it('hides standalone install buttons on the card and offers global installation in the confirmation dialog', async () => {
        await start(
            withAgent('codex', agent => {
                agent.status = 'missing';
                agent.canInstall = true;
                agent.canInstallGlobally = true;
                delete agent.path;
            })
        );
        expect(button(card('Codex'), 'Install')).toBeUndefined();
        expect(button(card('Codex'), 'Advanced')).toBeDefined();
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(button(dialog, 'Install')).toBeDefined();
        const command = vi.spyOn(store, 'command');
        await press(button(dialog, 'Install globally'));
        expect(command).toHaveBeenCalledWith({
            type: 'agent.maintain',
            id: 'codex',
            action: 'install',
            mode: 'global',
        });
    });

    it('checks before opening the confirmation dialog and offers the installation guide without Check again', async () => {
        await start(missing());
        expect(button(card('Codex'), 'Install')).toBeUndefined();
        expect(button(card('Codex'), 'Open installation guide')).toBeUndefined();
        expect(card('Codex').textContent).not.toContain('Install in the selected environment');
        const command = vi.spyOn(store, 'command');
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        expect(command).toHaveBeenCalledWith({ type: 'agents.refresh' });
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(button(dialog, 'Open installation guide')?.getAttribute('href')).toBe('https://example.org/setup');
        expect(button(dialog, 'Check again')).toBeUndefined();
    });

    it('does not open the missing provider dialog when switching devices while the pre-dialog check is pending', async () => {
        let resolveRefresh!: (result: CommandResult) => void;
        const firstTransport = overrideTransport(
            withAgent('codex', agent => {
                agent.status = 'missing';
                agent.enabled = false;
                agent.canInstall = true;
            }),
            {
                command: input =>
                    input.type === 'agents.refresh'
                        ? new Promise<CommandResult>(resolve => {
                              resolveRefresh = resolve;
                          })
                        : Promise.resolve({ ok: true, requestId: '1', data: {} }),
            }
        );
        const secondTransport = withAgent('codex', agent => {
            agent.status = 'ready';
            agent.enabled = true;
        });
        store = new RootStore(transport, {
            storage,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4555',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: ({ daemonId }) =>
                daemonId === enrolledDaemonId('conn_1', 'mach_1') ? firstTransport : secondTransport,
        });
        await store.load();
        const peer1 = await store.openEnrolledDaemon({
            connectionId: 'conn_1',
            machineId: 'mach_1',
            backendId: 'bk_1',
        });
        const peer2 = await store.openEnrolledDaemon({
            connectionId: 'conn_1',
            machineId: 'mach_2',
            backendId: 'bk_1',
        });
        await vi.waitFor(() => expect(peer1.agentsStatus).toBe('ready'));
        await vi.waitFor(() => expect(peer2.agentsStatus).toBe('ready'));

        const renderWith = (target: Transport) =>
            act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={store}>
                        <PlaceTransportProvider value={target}>
                            <ProvidersPage />
                        </PlaceTransportProvider>
                    </RootStoreProvider>
                );
            });

        await renderWith(peer1.gatedTransport);
        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));
        expect(resolveRefresh).toBeTypeOf('function');
        await renderWith(peer2.gatedTransport);
        await act(async () => {
            resolveRefresh({ ok: true, requestId: '1', data: {} });
        });
        expect(document.querySelector('[role="dialog"]')).toBeNull();
    });
});

describe('remote transport scope', () => {
    it('reads agents from the bound PlaceTransportProvider and sends commands to it', async () => {
        const remoteTransport = withAgent('codex', agent => {
            agent.signIn = { status: 'signed-in', account: { email: 'remote@example.com' }, checkedAt: 1 };
        });
        const localCommand = vi.spyOn(transport, 'command');
        const remoteCommand = vi.spyOn(remoteTransport, 'command');

        store = new RootStore(transport, {
            storage,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4555',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        await store.load();
        const peer = await store.openEnrolledDaemon({
            connectionId: 'conn_1',
            machineId: 'mach_1',
            backendId: 'bk_1',
        });
        await vi.waitFor(() => expect(peer.agentsStatus).toBe('ready'));

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <PlaceTransportProvider value={peer.gatedTransport}>
                        <ProvidersPage />
                    </PlaceTransportProvider>
                </RootStoreProvider>
            );
        });

        expect(card('Codex').textContent).toContain('remote@example.com');

        await press(switchOf(card('Codex'), 'Use Codex in Clowdy'));

        expect(remoteCommand).toHaveBeenCalledWith({ type: 'agent.update', id: 'codex', enabled: false });
        expect(localCommand).not.toHaveBeenCalled();
    });
});
