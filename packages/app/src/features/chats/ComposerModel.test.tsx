// @vitest-environment happy-dom
import { emptyComposerDoc } from '@clowdy/components/RichInput';
import { defaultAutopilotPolicy } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider, UiStore } from '../../stores';
import { Composer } from './Composer';
import { readRememberedMode, writeRememberedMode } from './chatModeMemory';
import { annotationsOf } from './composerAnnotations';
import { newChatDraftKey, saveDraft } from './composerDrafts';
import { composerEngine } from './composerEngine';
import { idleContextPreference } from './idleContextPreference';
import { readRemembered, writeRemembered } from './modelSelection';
import { type ModelStoreOptions, modelStore } from './modelTestKit';

import type { AgentModels, Chat, ChatMode, CommandResult, Run } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({
    error: vi.fn<(options: { message: string }) => void>(),
    success: vi.fn(),
}));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

/*
 * The model picker in the composer: what a first message creates the chat with, what a pick in a chat sends, and what is remembered.
 * The test build has no MobX observer, so the composer is drawn again by hand where the store or the chat changes.
 */

const accepted = (data: unknown = {}): CommandResult => ({ ok: true, requestId: 'request-1', data });
const refused: CommandResult = {
    ok: false,
    requestId: 'request-1',
    error: { code: 'conflict', message: 'The provider of a chat is fixed once its first message was sent' },
};

const transport = {
    getAnnotationDraftState: vi.fn(async (_project: string, key: string) => ({
        revision: 0,
        annotations: [...annotationsOf(key)],
    })),
    getDocsTree: vi.fn(async () => []),
    getProjectFiles: vi.fn(async () => []),
    getSkills: vi.fn(async () => ({ entries: [], tokens: 0, warnings: [] })),
};

let container: HTMLDivElement;
let root: Root;
let sent: CommandInput[];
let started: string[];
let chatNumber = 0;
let draw: () => Promise<void>;
let store: Awaited<ReturnType<typeof modelStore>>;
let ui: UiStore;

interface Page {
    /** The chat the composer is on; without one it is the new-chat page. */
    chat?: Chat;
    run?: Run;
    /** What the daemon answers to each command; a made chat carries the choice it was asked for. */
    answer?: (input: CommandInput) => CommandResult | Promise<CommandResult>;
    /** The project of the new-chat page (default `p`). */
    projectId?: string;
    /** Its space in the sidebar, when the device has another ID for it. */
    draftScopeProjectId?: string;
    daemonId?: string;
    /** What the project asks a new chat to start with. */
    defaults?: { engine?: string; mode?: ChatMode };
    initialModel?: { engine: string; model?: string; effort?: string };
}

/** A chat as the daemon makes it from `chat.create`. */
const madeFrom = (input: CommandInput): Chat => ({
    id: 'c-new',
    projectId: 'p',
    title: 'New chat',
    mode: 'autopilot',
    createdAt: 0,
    updatedAt: 0,
    ...(input.type === 'chat.create' && { engine: input.engine, model: input.model, effort: input.effort }),
});

async function mount(page: Page = {}, options: ModelStoreOptions = {}) {
    let current = page;

    store = await modelStore(options);
    ui = new UiStore();

    const command = vi.fn(async (input: CommandInput) => {
        sent.push(input);

        return (
            current.answer ??
            ((next: CommandInput) => (next.type === 'chat.create' ? accepted({ chat: madeFrom(next) }) : accepted()))
        )(input);
    });
    const root$ = {
        ...store,
        command,
        commandFor: (_transport: unknown, input: CommandInput) => command(input),
        refreshAgentsFor: async () => {},
        transport,
        daemonIdForTransport: (activeTransport: unknown) =>
            activeTransport === transport ? (current.daemonId ?? 'local') : undefined,
        availableCreateMachines: () => [{ daemonId: 'local', isLocal: true, name: 'This device' }],
        skillsRevision: 0,
        ui,
        selectedProject: { project: { id: 'p', folders: [{ id: 'f1', path: '/Users/dev/web' }] }, taskList: [] },
    } as unknown as RootStore;

    draw = () =>
        act(async () => {
            root.render(
                <RootStoreProvider value={root$}>
                    {current.chat ? (
                        <Composer chat={current.chat} run={current.run} />
                    ) : (
                        <Composer
                            chat={undefined}
                            run={undefined}
                            start={{
                                projectId: current.projectId ?? 'p',
                                draftScopeProjectId: current.draftScopeProjectId,
                                onStarted: chatId => started.push(chatId),
                                defaults: current.defaults,
                                initialModel: current.initialModel,
                            }}
                        />
                    )}
                </RootStoreProvider>
            );
        });

    await draw();

    return {
        /** Shows the composer again on what the store has by now: another chat, or the same one as it changed. */
        update: async (next: Partial<Page>) => {
            current = { ...current, ...next };
            await draw();
        },
    };
}

const field = () => container.querySelector<HTMLElement>('[contenteditable="true"]')!;
const editor = () => (field() as HTMLElement & { editor: Editor }).editor;
const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Model:"]');
const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
        element => (element.getAttribute('aria-label') ?? element.textContent) === label
    );
const submit = (method: 'Enter' | 'Send') => (method === 'Enter' ? pressEnter() : press(button('Send')));
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const slider = () => dialog()!.querySelector<HTMLElement>('[role="slider"]')!;
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const optionNamed = (name: string) => options().find(option => option.textContent === name)!;
const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
const tabNames = () => tabs().map(tab => tab.getAttribute('aria-label'));
const reveal = () =>
    [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.getAttribute('aria-expanded') !== null
    );
const stored = () => localStorage.getItem('clowdy:model-choice');
/** The Autopilot line under the box: a button that is pressed while Autopilot is on. */
const autopilot = () => container.querySelector<HTMLButtonElement>('button[aria-label="Agent mode"]');
const isAutopilotOn = () => autopilot()!.getAttribute('data-level') !== 'off';

function type(value: string) {
    act(() => {
        editor().commands.insertContent(value);
    });
}

const pressEnter = () =>
    act(async () => {
        field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });

const pointer = {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    width: 1,
    height: 1,
    pressure: 0.5,
    detail: 1,
};

const press = (element: Element | null | undefined) =>
    act(async () => {
        element!.dispatchEvent(new PointerEvent('pointerdown', pointer));
        element!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        element!.dispatchEvent(new PointerEvent('pointerup', pointer));
        element!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        element!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
    });

const settle = () =>
    act(async () => {
        await Promise.resolve();
    });

const key = (target: Element, name: string) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    });

async function openPicker() {
    await press(trigger());
    await settle();
}

/** Turns Autopilot on or off. */
const setAutopilot = (on: boolean) =>
    act(async () => {
        if (isAutopilotOn() !== on) {
            autopilot()!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }));
        }
    });

/** Picks a model by its name in the open popover's list (on the tab of its provider, when it is not the one the list starts on), and leaves the popover open. */
async function pickModel(name: string, provider?: string) {
    if (provider) await press(tabs().find(tab => tab.getAttribute('aria-label') === provider));

    await press(optionNamed(name));
}

/** Picks a model that is behind "More models", from the expanded list. */
async function pickMoreModel(name: string) {
    await press(reveal());
    await settle();
    await press(optionNamed(name));
}

/** A chat that has a choice of its own, with or without its orchestrator started. */
const chatOn = (rest: Partial<Chat> = {}): Chat => ({
    id: `c-model-${++chatNumber}`,
    projectId: 'p',
    title: 'A chat',
    mode: 'autopilot',
    createdAt: 0,
    updatedAt: 0,
    engine: 'claude',
    model: 'opus',
    effort: 'high',
    orchestratorRunId: 'r-1',
    ...rest,
});
const runOf = (rest: Partial<Run> = {}) =>
    ({ id: 'r-1', status: 'succeeded', engine: 'claude', model: 'opus', effort: 'high', ...rest }) as Run;

beforeEach(() => {
    localStorage.clear();
    saveDraft(newChatDraftKey('p'), emptyComposerDoc());
    toasts.error.mockClear();
    sent = [];
    started = [];
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('where a new chat starts', () => {
    const create = () => sent.find(input => input.type === 'chat.create');

    async function send(text: string) {
        type(text);
        await pressEnter();
    }

    it('creates a new chat with fast mode when explicitly enabled', async () => {
        await mount(
            {},
            {
                change: data => {
                    data.agentModels.claude.models.find(model => model.id === 'opus')!.supportsFast = true;
                },
            }
        );
        await openPicker();
        await pickModel('Opus 5.5');
        await press(dialog()?.querySelector('button[aria-label="Fast mode"]'));
        await key(dialog()!, 'Escape');
        await send('hello');
        expect(create()).toMatchObject({ type: 'chat.create', engine: 'claude', model: 'opus', fast: true });
    });

    it('draws Autopilot on the line under the message box, not inside its card', async () => {
        await mount();

        const card = container.querySelector('[contenteditable="true"]')!.closest('[class*="surface"]')!;

        expect(card.contains(autopilot())).toBe(false);
        expect(card.nextElementSibling?.contains(autopilot())).toBe(true);
    });

    it('starts in Copilot when the project asks for no mode and none was picked before', async () => {
        await mount();

        expect(isAutopilotOn()).toBe(true);
    });

    it('starts in the mode its project asks for', async () => {
        await mount({ defaults: { mode: 'default' } });

        expect(isAutopilotOn()).toBe(false);

        await send('Build the thing');

        expect(create()).toMatchObject({ mode: 'default' });
    });

    it('remembers the mode that was picked, and the next new chat starts in it', async () => {
        await mount();

        await setAutopilot(false);
        expect(readRememberedMode()).toBe('default');
        expect(isAutopilotOn()).toBe(false);

        act(() => root.unmount());
        root = createRoot(container);
        await mount();

        expect(isAutopilotOn()).toBe(false);

        await send('Build the thing');

        expect(create()).toMatchObject({ mode: 'default' });
    });

    it('lets the mode its project asks for win over the one picked last', async () => {
        writeRememberedMode('default');
        await mount({ defaults: { mode: 'autopilot' } });

        expect(isAutopilotOn()).toBe(true);
    });

    it('keeps a mode picked on the page of one project off the page of another', async () => {
        const page = await mount({ projectId: 'p', defaults: { mode: 'autopilot' } });

        await setAutopilot(false);
        saveDraft(newChatDraftKey('q'), emptyComposerDoc());
        await page.update({ projectId: 'q', defaults: { mode: 'autopilot' } });

        expect(isAutopilotOn()).toBe(true);
    });

    it("starts on the provider its project asks for, even when another was picked last, on that provider's default model", async () => {
        writeRemembered({ engine: 'claude', models: {}, efforts: {} });
        await mount({ defaults: { engine: 'codex' } });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6.2 Sol, Low');

        await send('Build the thing');

        expect(create()).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol' });
    });

    it("lets the person's own pick in the box come before the provider its project asks for", async () => {
        await mount({ defaults: { engine: 'codex' } });
        await openPicker();
        await pickModel('Opus 5.5', 'Claude Code');
        await send('Build the thing');

        expect(create()).toMatchObject({ engine: 'claude', model: 'opus' });
    });

    it('keeps the draft and changes to an available provider when the picked one is switched off', async () => {
        const page = await mount({ defaults: { engine: 'claude' } });
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        type('Build the thing');

        store.agents.find(agent => agent.id === 'codex')!.enabled = false;
        await page.update({});
        await pressEnter();

        expect(create()).toMatchObject({ engine: 'claude' });
        expect(sent.find(input => input.type === 'chat.send')).toMatchObject({ text: 'Build the thing' });
    });

    it('keeps a picked provider while agents are loading', async () => {
        const page = await mount({ defaults: { engine: 'claude' } });
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        const agents = store.agents;
        store.agentsStatus = 'loading';
        store.agents = [];
        await page.update({});
        store.agents = agents;
        store.agentsStatus = 'ready';
        await page.update({});
        await send('Build the thing');

        expect(create()).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol' });
    });

    it('starts with the handoff model and effort without changing remembered defaults', async () => {
        const before = stored();
        await mount({
            defaults: { engine: 'claude' },
            initialModel: { engine: 'claude', model: 'sonnet', effort: 'low' },
        });
        await send('Continue');
        expect(create()).toMatchObject({ engine: 'claude', model: 'sonnet', effort: 'low' });
        expect(stored()).toBe(before);
    });

    it('uses the selected agent after changing from a handoff model', async () => {
        await mount({
            defaults: { engine: 'claude' },
            initialModel: { engine: 'claude', model: 'sonnet', effort: 'low' },
        });
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        await send('Continue');
        expect(create()).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol' });
    });

    it('tells the window which provider is picked, for the limits in the header of a phone', async () => {
        await mount({ defaults: { engine: 'claude' } });
        expect(composerEngine(newChatDraftKey('p'))).toBe('claude');

        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        expect(composerEngine(newChatDraftKey('p'))).toBe('codex');
    });

    it('names the space of the sidebar for it when the device has another ID for the space', async () => {
        await mount({ defaults: { engine: 'claude' }, projectId: 'p-device', draftScopeProjectId: 'p' });

        expect(composerEngine(newChatDraftKey('p'))).toBe('claude');
        expect(composerEngine(newChatDraftKey('p-device'))).toBeUndefined();
    });

    it('starts on the provider that was picked last when its project asks for none', async () => {
        writeRemembered({ engine: 'codex', models: {}, efforts: {} });
        await mount();
        await send('Build the thing');

        expect(create()).toMatchObject({ engine: 'codex' });
    });
});

describe('on the new-chat page', () => {
    it("starts on the provider's default model and level when nothing was picked before", async () => {
        await mount();

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');
    });

    it('starts the chat on what the picker holds: the provider, the model and the level', async () => {
        await mount();
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        await key(slider(), 'End');
        type('Build the thing');
        await pressEnter();

        expect(sent).toEqual([
            {
                type: 'chat.create',
                projectId: 'p',
                mode: 'autopilot',
                autopilotPolicy: defaultAutopilotPolicy('safe'),
                engine: 'codex',
                model: 'gpt-6.2-sol',
                effort: 'ultra',
            },
            { type: 'chat.send', chatId: 'c-new', text: 'Build the thing', mode: 'steer' },
        ]);
        expect(started).toEqual(['c-new']);
    });

    it('creates the chat with the starting choice when nothing was touched', async () => {
        await mount();
        type('Build the thing');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'claude',
            model: 'opus',
            effort: 'high',
        });
    });

    it('leaves out the level of a model that has none', async () => {
        await mount();
        await openPicker();
        await pickMoreModel('Haiku 4.5');
        type('Build the thing');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'claude',
            model: 'claude-haiku-4-5-20251001',
        });
    });

    it('remembers every pick, the level too, and starts the next new chat on it', async () => {
        await mount();
        await openPicker();
        await pickModel('Fable 5.2');
        await key(slider(), 'Home');

        expect(readRemembered()).toEqual({
            engine: 'claude',
            models: { claude: 'fable' },
            efforts: { 'claude/fable': 'low' },
            recent: [{ engine: 'claude', model: 'fable' }],
        });

        act(() => root.unmount());
        root = createRoot(container);
        await mount();

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Fable 5.2, Low');

        type('Next one');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'claude',
            model: 'fable',
            effort: 'low',
        });
    });

    it('starts on the provider that was picked last, with its last model and level', async () => {
        writeRemembered({ engine: 'codex', models: { codex: 'gpt-6-luna' }, efforts: { 'codex/gpt-6-luna': 'max' } });
        await mount();

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6 Luna, Max');

        type('Go');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'codex',
            model: 'gpt-6-luna',
            effort: 'max',
        });
    });

    it('starts on the first provider that can be used when the remembered one cannot', async () => {
        writeRemembered({ engine: 'codex', models: {}, efforts: {} });
        await mount(
            {},
            {
                change: data => {
                    data.agents.find(agent => agent.id === 'codex')!.enabled = false;
                },
            }
        );

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');
    });

    it('looks again at the models as they arrive until something is picked, and never after', async () => {
        const arrive: (() => void)[] = [];
        const read = (_agentId: string, fixture: AgentModels) =>
            new Promise<AgentModels>(resolve => {
                arrive.push(() => resolve(fixture));
            });
        const { update } = await mount({}, { read, preload: false });

        // Nothing is known yet: the provider only, with a spinner.
        expect(trigger()!.textContent).toBe('Model');
        expect(trigger()!.querySelector('[role="status"]')).not.toBeNull();

        await act(async () => arrive.forEach(resolve => resolve()));
        await update({});

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');

        await openPicker();
        await pickModel('Sonnet 5.5');
        writeRemembered({ engine: 'codex', models: { codex: 'gpt-6-luna' }, efforts: {} });
        await update({});

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Sonnet 5.5, High');
    });

    it('keeps what was remembered when the page opened, whatever is written to the memory meanwhile, until something is picked', async () => {
        writeRemembered({ engine: 'codex', models: { codex: 'gpt-6-luna' }, efforts: { 'codex/gpt-6-luna': 'max' } });

        const { update } = await mount();

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6 Luna, Max');

        writeRemembered({ engine: 'claude', models: { claude: 'fable' }, efforts: { 'claude/fable': 'low' } });
        await update({});

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6 Luna, Max');
    });

    it('lets the first message go while the models are still being read, on the provider alone', async () => {
        await mount({}, { read: () => new Promise<AgentModels>(() => undefined), preload: false });
        type('Build the thing');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'claude',
        });
    });

    it('has a strip with a tab for each provider that is on, in the order Claude Code, Codex, Grok Build, on the provider that is held', async () => {
        await mount();
        await openPicker();

        expect(tabNames()).toEqual(['Claude Code', 'Codex', 'Grok Build']);
        expect(
            tabs()
                .filter(tab => tab.getAttribute('aria-selected') === 'true')
                .map(tab => tab.getAttribute('aria-label'))
        ).toEqual(['Claude Code']);
        expect(document.querySelectorAll('[role="listbox"] header')).toHaveLength(0);
        expect(options().map(option => option.textContent)).toEqual([
            'Opus 5.5',
            'Fable 5.2',
            'Sonnet 5.5',
            'Haiku 5.5',
        ]);
    });

    it('turns the list to another provider with a tab and picks nothing, and sends the provider with the first message only when a model of it is picked', async () => {
        await mount();
        await openPicker();
        await press(tabs()[1]);

        expect(options().map(option => option.textContent)).toEqual([
            'GPT-6.2 Sol',
            'GPT-6 Sol',
            'GPT-6 Luna',
            'GPT-6 Mini',
            'GPT-6 Codex',
        ]);
        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');
        expect(stored()).toBeNull();

        type('Build the thing');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'claude',
            model: 'opus',
            effort: 'high',
        });
    });

    it('picks a model from the expanded list of the provider the strip shows', async () => {
        await mount();
        await openPicker();
        await press(tabs()[2]);
        await press(reveal());
        await settle();

        expect(
            options()
                .slice(-5)
                .map(option => option.textContent)
        ).toEqual(['Claude Opus 5', 'Claude Opus 4.8', 'Gemini 4 Carbon', 'GPT-5.5', 'Muse Wonder 1.0']);

        await press(optionNamed('Gemini 4 Carbon'));
        type('Go');
        await pressEnter();

        expect(sent[0]).toEqual({
            type: 'chat.create',
            projectId: 'p',
            mode: 'autopilot',
            autopilotPolicy: defaultAutopilotPolicy('safe'),
            engine: 'grok',
            model: 'gemini-4-carbon',
            effort: 'high',
        });
        expect(readRemembered()).toMatchObject({ engine: 'grok', models: { grok: 'gemini-4-carbon' } });
    });

    it('leaves out a provider that is off, and has no strip with one', async () => {
        await mount(
            {},
            {
                change: data => {
                    for (const agent of data.agents) agent.enabled = agent.id === 'codex';
                },
            }
        );

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6.2 Sol, Low');

        await openPicker();

        expect(tabs()).toEqual([]);
        expect(options().length).toBeGreaterThan(0);
        expect(
            options()
                .filter(option => option.hasAttribute('data-engine'))
                .every(option => option.getAttribute('data-engine') === 'codex')
        ).toBe(true);
    });

    it('leaves out a provider that is not installed', async () => {
        await mount(
            {},
            {
                change: data => {
                    data.agents.find(agent => agent.id === 'grok')!.status = 'missing';
                },
            }
        );
        await openPicker();

        expect(tabNames()).toEqual(['Claude Code', 'Codex']);
    });

    describe('with no provider on', () => {
        const allOff = {
            change: (data: Parameters<NonNullable<ModelStoreOptions['change']>>[0]) => {
                for (const agent of data.agents) agent.enabled = false;
            },
        };

        it('replaces Send with Set up a provider and opens provider settings', async () => {
            await mount({}, allOff);
            ui.setSettingsDaemonId('enrolled:conn_1:mach_1');

            const setup = button('Set up a provider')!;
            expect(trigger()).toBeNull();
            expect(button('Send')).toBeUndefined();
            expect(setup.disabled).toBe(false);
            await press(setup);
            expect([ui.settingsOpen, ui.settingsPage, ui.settingsDaemonId]).toEqual([true, 'providers', 'local']);
            expect(sent).toEqual([]);
        });

        it('keeps the draft and explains why settings cannot open for a shared device', async () => {
            await mount({ daemonId: 'enrolled:conn_1:mach_1' }, allOff);
            type('Build the thing');
            await press(button('Set up a provider')!);

            expect(ui.settingsOpen).toBe(false);
            expect(toasts.error).toHaveBeenCalledWith({
                message: 'Provider settings are unavailable on this device',
            });
            expect(sent).toEqual([]);
            expect(editor().getText()).toBe('Build the thing');
        });

        it('says nothing of it while the agents are still being read', async () => {
            await mount({}, { agentsLoading: true });

            expect(button('Set up a provider')).toBeUndefined();
            expect(trigger()).toBeNull();
        });

        it.each(['Set up a provider', 'Enter'] as const)(
            'opens provider settings on %s and keeps the draft',
            async method => {
                const { update } = await mount({}, allOff);
                type('Build the thing');
                if (method === 'Enter') await pressEnter();
                else await press(button('Set up a provider')!);

                expect([ui.settingsOpen, ui.settingsPage]).toEqual([true, 'providers']);
                expect(sent).toEqual([]);
                expect(editor().getText()).toBe('Build the thing');

                const codex = store.agents.find(agent => agent.id === 'codex')!;
                codex.enabled = true;
                codex.status = 'ready';
                codex.signIn = { status: 'signed-in', checkedAt: 1 };
                await update({});

                expect(button('Set up a provider')).toBeUndefined();
                expect(trigger()).not.toBeNull();
                await submit(method === 'Enter' ? 'Enter' : 'Send');
                expect(sent.map(command => command.type)).toEqual(['chat.create', 'chat.send']);
                expect(sent[1]).toMatchObject({ text: 'Build the thing' });
            }
        );

        it("keeps a chat's own choice in its page, whatever is on", async () => {
            const { update } = await mount({ chat: chatOn(), run: runOf() }, allOff);

            // The chat's own provider is read when the composer first asks, and the composer is drawn again as the list comes.
            await update({});

            expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');
        });
    });

    it.each([
        ['Sign in', 'local'],
        ['Enter', 'enrolled:conn_1:mach_1'],
    ] as const)(
        'opens sign-in from %s on %s without losing the draft and sends after success',
        async (method, daemonId) => {
            const page = await mount(
                { defaults: { engine: 'codex' }, daemonId },
                {
                    change: data => {
                        data.agents.find(agent => agent.id === 'codex')!.signIn = {
                            status: 'signed-out',
                            checkedAt: 1,
                        };
                        data.agents = observable(data.agents);
                    },
                }
            );

            const signIn = button('Sign in to Codex')!;
            const endControls = Array.from(trigger()!.parentElement!.children);
            expect(button('Send')).toBeUndefined();
            expect(signIn.parentElement).toBe(trigger()!.parentElement);
            expect(endControls.indexOf(signIn)).toBeGreaterThan(endControls.indexOf(trigger()!));
            type('Build the thing');
            if (method === 'Sign in') await press(signIn);
            else await pressEnter();

            expect(ui.settingsOpen).toBe(false);
            expect(document.querySelector('[role="dialog"]')).not.toBeNull();
            expect(sent).toEqual([{ type: 'agent.signIn', id: 'codex' }]);
            expect(editor().getText()).toBe('Build the thing');

            const agent = store.agents.find(agent => agent.id === 'codex')!;
            act(() => {
                runInAction(() => {
                    agent.signIn = { status: 'signed-in', account: { email: 'signed-in@example.com' }, checkedAt: 2 };
                    agent.signInSession = { step: 'done', startedAt: 1 };
                });
            });
            await page.update({});

            expect(document.querySelector('[role="dialog"]')).toBeNull();
            await press(button('Send'));
            expect(sent.filter(command => command.type === 'chat.send')).toMatchObject([{ text: 'Build the thing' }]);
        }
    );

    it('opens sign-in in a started chat whose selected provider is signed out', async () => {
        await mount(
            { chat: chatOn({ orchestratorRunId: 'r-started' }), run: runOf() },
            {
                change: data => {
                    data.agents.find(agent => agent.id === 'claude')!.signIn = { status: 'signed-out', checkedAt: 1 };
                },
            }
        );
        type('Continue the work');
        await press(button('Sign in to Claude Code'));

        expect(ui.settingsOpen).toBe(false);
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
        expect(sent).toEqual([{ type: 'agent.signIn', id: 'claude' }]);
        expect(editor().getText()).toBe('Continue the work');
    });

    describe('after a first message failed', () => {
        const failsToSend = (input: CommandInput) =>
            input.type === 'chat.send'
                ? refused
                : input.type === 'chat.create'
                  ? accepted({ chat: madeFrom(input) })
                  : accepted();

        it('sends a pick of another provider to the chat it made, with the provider, and the retry goes to that chat', async () => {
            await mount({ answer: failsToSend });
            type('Build the thing');
            await pressEnter();
            await openPicker();
            await pickModel('GPT-6 Sol', 'Codex');

            expect(sent.map(input => input.type)).toEqual(['chat.create', 'chat.send', 'chat.setModel']);
            expect(sent[2]).toEqual({
                type: 'chat.setModel',
                chatId: 'c-new',
                engine: 'codex',
                model: 'gpt-6-sol',
                effort: 'high',
            });
            expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6 Sol, High');

            await key(dialog()!, 'Escape');
            await settle();
            await openPicker();

            // No orchestrator has started, so the provider may still change; the pick is the first of the recent models.
            expect(tabNames()).toEqual(['Recent models', 'Claude Code', 'Codex', 'Grok Build']);
        });

        it('keeps the chat it made on its own choice, and does not call it a page with no provider, when every provider is switched off after', async () => {
            const { update } = await mount({ answer: failsToSend });

            type('Build the thing');
            await pressEnter();

            for (const agent of store.agents) agent.enabled = false;

            await update({});

            expect(container.querySelector('button[aria-label="No provider"]')).toBeNull();
            // Its provider lists nothing now: the model shows by its id.
            expect(trigger()!.getAttribute('aria-label')).toBe('Model: opus');
        });

        it('does not carry the chat it made into the new-chat page of another project', async () => {
            const { update } = await mount({ answer: failsToSend });

            type('Build the thing');
            await pressEnter();

            expect(sent.map(input => input.type)).toEqual(['chat.create', 'chat.send']);

            await update({ projectId: 'q' });
            sent.length = 0;
            type('Another thing');
            await pressEnter();

            // The new page of the other project makes a chat of its own, and a pick there is not sent to the first project's chat.
            expect(sent.map(input => input.type)).toEqual(['chat.create', 'chat.send']);
            expect(sent[0]).toMatchObject({ type: 'chat.create', projectId: 'q' });
        });

        it('leaves the provider out of a pick of another model of the same one', async () => {
            await mount({ answer: failsToSend });
            type('Build the thing');
            await pressEnter();
            await openPicker();
            await pickModel('Fable 5.2');

            expect(sent[2]).toEqual({ type: 'chat.setModel', chatId: 'c-new', model: 'fable', effort: 'high' });
        });
    });
});

describe('in a chat', () => {
    it('draws no Autopilot on a thread, which always runs in autopilot and cannot ask the person', async () => {
        await mount({ chat: chatOn({ parentChatId: 'c-parent' }), run: runOf() });

        expect(autopilot()).toBeNull();
    });

    it('draws Autopilot on a chat of the person', async () => {
        await mount({ chat: chatOn(), run: runOf() });

        expect(isAutopilotOn()).toBe(true);
    });

    it("holds the chat's own choice, as the store has it by now", async () => {
        const chat = chatOn({ model: 'fable', effort: 'max' });
        const { update } = await mount({ chat, run: runOf() });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Fable 5.2, Max');

        await update({ chat: { ...chat, model: 'sonnet', effort: 'low' } });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Sonnet 5.5, Low');
    });

    it('enables and disables fast mode for an existing chat', async () => {
        const chat = chatOn();
        const { update } = await mount(
            { chat, run: runOf() },
            {
                change: data => {
                    data.agentModels.claude.models.find(model => model.id === 'opus')!.supportsFast = true;
                },
            }
        );
        await openPicker();
        const toggle = () => dialog()?.querySelector('button[aria-label="Fast mode"]');
        await press(toggle());
        expect(sent[0]).toMatchObject({ type: 'chat.setModel', chatId: chat.id, fast: true });
        await update({ chat: { ...chat, fast: true } });
        await press(toggle());
        expect(sent[1]).toMatchObject({ type: 'chat.setModel', chatId: chat.id, fast: false });
    });

    it('sends a picked model to the chat with its level, and not the provider', async () => {
        const chat = chatOn();

        await mount({ chat, run: runOf() });
        await openPicker();
        await pickModel('Fable 5.2');

        expect(sent).toEqual([{ type: 'chat.setModel', chatId: chat.id, model: 'fable', effort: 'high' }]);
    });

    it('sends a model with no levels with no level, to clear the one the chat had', async () => {
        const chat = chatOn();

        await mount({ chat, run: runOf() });
        await openPicker();
        await pickMoreModel('Haiku 4.5');

        expect(sent).toEqual([
            { type: 'chat.setModel', chatId: chat.id, model: 'claude-haiku-4-5-20251001', effort: null },
        ]);
    });

    it("sends a moved slider as the chat's model with the new level", async () => {
        const chat = chatOn();

        await mount({ chat, run: runOf() });
        await openPicker();
        await key(slider(), 'End');

        expect(sent).toEqual([{ type: 'chat.setModel', chatId: chat.id, model: 'opus', effort: 'max' }]);
    });

    it('sends nothing for the model already in force', async () => {
        await mount({ chat: chatOn(), run: runOf() });
        await openPicker();
        await pickModel('Opus 5.5');

        expect(sent).toEqual([]);
    });

    it("shows the model the daemon took at once, and not the old one until the chat's record gets here", async () => {
        const chat = chatOn();
        const { update } = await mount({ chat, run: runOf() });

        await openPicker();
        await pickModel('Fable 5.2');

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Fable 5.2, High');
        expect(optionNamed('Fable 5.2').getAttribute('aria-selected')).toBe('true');

        // The record comes, and the store is what the pill reads again.
        await update({ chat: { ...chat, model: 'fable' } });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Fable 5.2, High');

        // Another client changed the chat after: the pill follows it.
        await update({ chat: { ...chat, model: 'sonnet', effort: 'low' } });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Sonnet 5.5, Low');
    });

    it("does not bring a pick back when the chat's record, which has moved past it, returns to what it was before the pick", async () => {
        const chat = chatOn();
        const { update } = await mount({ chat, run: runOf() });

        await openPicker();
        await pickModel('Fable 5.2');
        await update({ chat: { ...chat, model: 'fable' } });
        await update({ chat });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');
    });

    it('applies reasoning effort changes optimistically while chat.setModel is in flight and ignores stale out-of-order responses', async () => {
        const chat = chatOn({ effort: 'medium' });
        const resolvers: Array<(result: CommandResult) => void> = [];
        const { update } = await mount({
            chat,
            run: runOf(),
            answer: () =>
                new Promise<CommandResult>(resolve => {
                    resolvers.push(resolve);
                }),
        });

        await openPicker();
        expect(slider().getAttribute('aria-valuetext')).toBe('Medium');

        // First jump to High, then immediately to Max before either daemon response returns.
        await key(slider(), 'ArrowRight');
        expect(slider().getAttribute('aria-valuetext')).toBe('High');
        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');

        await key(slider(), 'End');
        expect(slider().getAttribute('aria-valuetext')).toBe('Max');
        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, Max');

        // Earlier response and intermediate chat update must not flash the slider back to High.
        await act(async () => {
            resolvers.shift()?.(accepted());
        });
        await update({ chat: { ...chat, effort: 'high' } });
        expect(slider().getAttribute('aria-valuetext')).toBe('Max');

        // Final response and record settle cleanly.
        await act(async () => {
            resolvers.shift()?.(accepted());
        });
        await update({ chat: { ...chat, effort: 'max' } });
        expect(slider().getAttribute('aria-valuetext')).toBe('Max');
    });

    it('keeps a pending pick when switching to another chat and back before the original record catches up', async () => {
        const chatA = chatOn({ id: 'c-a', effort: 'medium' });
        const chatB = chatOn({ id: 'c-b', effort: 'max' });
        let resolveCommand!: (result: CommandResult) => void;
        const { update } = await mount({
            chat: chatA,
            run: runOf(),
            answer: () =>
                new Promise<CommandResult>(resolve => {
                    resolveCommand = resolve;
                }),
        });

        await openPicker();
        await key(slider(), 'End');
        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, Max');

        // Switch to chatB (which already has effort 'max') while chatA's command settles.
        await update({ chat: chatB, run: runOf({ id: 'r-b' }) });
        await act(async () => {
            resolveCommand(accepted());
        });

        // Returning to chatA before its store update arrives must still show the settled pending effort.
        await update({ chat: chatA, run: runOf() });
        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, Max');

        // Once chatA's record catches up and later changes externally, the pill follows the store.
        await update({ chat: { ...chatA, effort: 'max' }, run: runOf() });
        await update({ chat: { ...chatA, effort: 'low' }, run: runOf() });
        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, Low');
    });

    it('keeps the old model on the pill when the daemon refused the pick', async () => {
        await mount({ chat: chatOn(), run: runOf(), answer: () => refused });
        await openPicker();
        await pickModel('Fable 5.2');

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');
    });

    it("shows Claude's hidden default as the model it stands for, checked in the list", async () => {
        await mount({ chat: chatOn({ model: 'default' }), run: runOf({ model: 'default' }) });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: Opus 5.5, High');

        await openPicker();

        expect(
            options()
                .filter(option => option.getAttribute('aria-selected') === 'true')
                .map(option => option.textContent)
        ).toEqual(['Opus 5.5']);
    });

    it('remembers a pick the daemon took, the level too', async () => {
        const chat = chatOn();
        const { update } = await mount({ chat, run: runOf() });

        await openPicker();
        await pickModel('Sonnet 5.5');
        // The chat comes back from the daemon on the new model.
        await update({ chat: { ...chat, model: 'sonnet' } });
        await key(slider(), 'Home');

        expect(readRemembered()).toEqual({
            engine: 'claude',
            models: { claude: 'sonnet' },
            efforts: { 'claude/sonnet': 'low' },
            recent: [{ engine: 'claude', model: 'sonnet' }],
        });
    });

    it('says what the daemon refused, and remembers nothing of it', async () => {
        await mount({ chat: chatOn(), run: runOf(), answer: () => refused });
        await openPicker();
        await pickModel('Sonnet 5.5');

        expect(toasts.error).toHaveBeenCalledWith({
            message: 'The provider of a chat is fixed once its first message was sent',
        });
        expect(stored()).toBeNull();
    });

    it('offers other providers and switches on the next message in the same chat', async () => {
        const chat = chatOn();
        await mount({ chat, run: runOf() });
        await openPicker();

        expect(tabNames()).toEqual(['Claude Code', 'Codex', 'Grok Build']);
        await press(tabs()[1]);
        await press(optionNamed('GPT-6.2 Sol'));
        expect(sent).toEqual([]);

        type('Continue here');
        await pressEnter();
        expect(sent[0]).toMatchObject({
            type: 'chat.send',
            chatId: chat.id,
            text: 'Continue here',
            mode: 'handoff',
            sessionHandoff: { engine: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        });

        // A second message can be sent while the provider change is still on its way through the feed.
        type('Follow up');
        await pressEnter();
        expect(sent[1]).toMatchObject({ type: 'chat.send', chatId: chat.id, text: 'Follow up' });
        expect(sent[1]).not.toHaveProperty('sessionHandoff');
        expect(sent[1]).not.toHaveProperty('mode', 'handoff');
    });

    it('keeps workflow workers on their configured provider', async () => {
        const chat = chatOn({ workflowRunId: 'workflow-1' });
        await mount({ chat, run: runOf() });
        await openPicker();

        expect(tabNames()).toEqual([]);
        await press(optionNamed('Fable 5.2'));
        expect(sent).toEqual([{ type: 'chat.setModel', chatId: chat.id, model: 'fable', effort: 'high' }]);
    });

    it('includes the configured idle threshold on a regular send only while enabled', async () => {
        const chat = chatOn();
        await mount({ chat, run: runOf() });
        try {
            idleContextPreference.setThreshold(250_000);
            type('Continue with context refresh');
            await pressEnter();
            idleContextPreference.setEnabled(false);
            type('Continue with context refresh off');
            await pressEnter();

            expect(sent).toHaveLength(2);
            expect(sent[0]).toMatchObject({ type: 'chat.send', chatId: chat.id, idleContextThreshold: 250_000 });
            expect(sent[1]).not.toHaveProperty('idleContextThreshold');
        } finally {
            idleContextPreference.setEnabled(true);
            idleContextPreference.setThreshold(200_000);
        }
    });

    it('can retry an undelivered message after idle renewal is turned off', async () => {
        const chat = chatOn();
        const { update } = await mount({ chat, run: runOf(), answer: () => ({ ...refused, requestId: 'unsent' }) });
        idleContextPreference.setEnabled(true);
        try {
            type('Keep this message');
            await pressEnter();
            expect(sent[0]).toHaveProperty('idleContextThreshold', 200_000);

            idleContextPreference.setEnabled(false);
            await update({ answer: () => accepted() });
            await pressEnter();
            expect(sent[1]).toMatchObject({
                chatId: chat.id,
                text: 'Keep this message',
                requestId: sent[0]?.requestId,
            });
            expect(sent[1]).not.toHaveProperty('idleContextThreshold');
        } finally {
            idleContextPreference.setEnabled(true);
        }
    });

    it('keeps a handoff message in the draft until the current turn finishes', async () => {
        const chat = chatOn();
        const { update } = await mount({ chat, run: runOf({ status: 'running' }) });
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        type('Send after the current turn');
        await pressEnter();
        expect(sent).toEqual([]);

        await update({ run: runOf() });
        await pressEnter();
        expect(sent[0]).toMatchObject({
            type: 'chat.send',
            mode: 'handoff',
            text: 'Send after the current turn',
            sessionHandoff: { engine: 'codex' },
        });
    });

    it('can return to the current provider without handing off on send', async () => {
        const chat = chatOn();
        await mount({ chat, run: runOf() });
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        await pickModel('Opus 5.5', 'Claude Code');

        type('Keep this provider');
        await pressEnter();
        expect(sent).toEqual([
            expect.objectContaining({ type: 'chat.send', chatId: chat.id, text: 'Keep this provider' }),
        ]);
        expect(sent[0]).not.toHaveProperty('sessionHandoff');
        expect(sent[0]).not.toHaveProperty('mode', 'handoff');
    });

    it('keeps the message and destination when a handoff is refused and the draft is reopened', async () => {
        const chat = chatOn();
        const { update } = await mount({ chat, run: runOf(), answer: () => refused });
        await openPicker();
        await pickModel('GPT-6.2 Sol', 'Codex');
        type('Try again in this chat');
        await pressEnter();

        await update({ chat: chatOn() });
        await update({ chat, answer: () => accepted() });
        await pressEnter();
        expect(sent[1]).toMatchObject({
            type: 'chat.send',
            chatId: chat.id,
            mode: 'handoff',
            text: 'Try again in this chat',
            sessionHandoff: { engine: 'codex' },
        });
    });

    it('can change the provider too while there is no orchestrator yet, and sends it', async () => {
        const chat = chatOn({ orchestratorRunId: undefined });

        await mount({ chat });
        await openPicker();

        expect(tabNames()).toEqual(['Claude Code', 'Codex', 'Grok Build']);

        await press(tabs()[1]);
        await press(optionNamed('GPT-6.2 Sol'));

        expect(sent).toEqual([
            { type: 'chat.setModel', chatId: chat.id, engine: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
        ]);
    });

    it('clears the model when choosing the provider default in an existing chat', async () => {
        const chat = chatOn();

        await mount(
            { chat, run: runOf() },
            {
                change: data => {
                    data.agentModels.claude = { state: 'unavailable', models: [] };
                },
            }
        );
        await openPicker();
        await press(options().find(option => option.getAttribute('data-engine') === 'claude'));

        expect(sent).toEqual([{ type: 'chat.setModel', chatId: chat.id, model: null, effort: null }]);
    });

    it('allows changing the model while the orchestrator works', async () => {
        await mount({ chat: chatOn(), run: runOf({ status: 'running' }) });

        expect(trigger()!.disabled).toBe(false);

        await openPicker();

        await pickModel('Fable 5.2');

        expect(sent).toEqual([expect.objectContaining({ type: 'chat.setModel', model: 'fable' })]);
    });

    it('shows a model the provider no longer lists by its id', async () => {
        await mount({ chat: chatOn({ model: 'claude-sonnet-3-7' }), run: runOf({ model: 'claude-sonnet-3-7' }) });

        expect(trigger()!.getAttribute('aria-label')).toBe('Model: claude-sonnet-3-7');
    });

    describe('with no model', () => {
        // A chat from before models were stored: it ran on the agent's own default.
        const bare = (rest: Partial<Chat> = {}) => chatOn({ model: undefined, effort: undefined, ...rest });

        it('reads the provider on the pill and opens the list with no model checked', async () => {
            await mount({ chat: bare(), run: runOf({ model: undefined, effort: undefined }) });

            expect(trigger()!.getAttribute('aria-label')).toBe('Model: Claude Code');

            await openPicker();

            expect(dialog()!.querySelectorAll('[role="option"][aria-selected="true"]')).toHaveLength(0);
            expect(slider()).toBeNull();
            expect(dialog()!.textContent).not.toContain('Reasoning effort');
        });

        it("starts on the chat's provider and sends the pick as the chat's first model", async () => {
            const chat = bare();

            await mount({ chat, run: runOf({ model: undefined, effort: undefined }) });
            await openPicker();

            expect(
                tabs()
                    .find(tab => tab.getAttribute('aria-selected') === 'true')
                    ?.getAttribute('aria-label')
            ).toBe('Claude Code');
            expect(options().filter(option => option.getAttribute('aria-selected') === 'true')).toEqual([]);

            await press(optionNamed('Sonnet 5.5'));

            expect(sent).toEqual([{ type: 'chat.setModel', chatId: chat.id, model: 'sonnet', effort: 'high' }]);
        });
    });

    describe('from before chats had a choice of their own', () => {
        it('shows what the orchestrator started on', async () => {
            await mount({
                chat: chatOn({ engine: undefined, model: undefined, effort: undefined }),
                run: runOf({ engine: 'codex', model: 'gpt-6-sol', effort: 'xhigh' }),
            });

            expect(trigger()!.getAttribute('aria-label')).toBe('Model: GPT-6 Sol, Extra high');
        });

        it('shows nothing when there is no orchestrator either', async () => {
            await mount({
                chat: chatOn({ engine: undefined, model: undefined, effort: undefined, orchestratorRunId: undefined }),
            });

            expect(trigger()).toBeNull();
            expect(autopilot()).not.toBeNull();
        });

        it('sends a pick as it does for any chat', async () => {
            const chat = chatOn({ engine: undefined, model: undefined, effort: undefined });

            await mount({ chat, run: runOf({ engine: 'claude', model: 'opus', effort: 'high' }) });
            await openPicker();
            await pickModel('Fable 5.2');

            expect(sent).toEqual([{ type: 'chat.setModel', chatId: chat.id, model: 'fable', effort: 'high' }]);
        });
    });
});

describe('pressing the card', () => {
    const mouseDown = async (target: Element) => {
        const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });

        await act(async () => {
            target.dispatchEvent(event);
        });

        return event;
    };

    it('leaves a press on the pill to the pill', async () => {
        await mount({ chat: chatOn(), run: runOf() });

        expect((await mouseDown(trigger()!)).defaultPrevented).toBe(false);
    });

    it('leaves a press inside the open popover to the popover, and does not move the caret to the text', async () => {
        await mount({ chat: chatOn(), run: runOf() });
        await openPicker();
        (document.activeElement as HTMLElement | null)?.blur();

        const event = await mouseDown(dialog()!);

        expect(event.defaultPrevented).toBe(false);
        expect(document.activeElement).not.toBe(field());

        expect((await mouseDown(optionNamed('Fable 5.2'))).defaultPrevented).toBe(false);
    });
});
