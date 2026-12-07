// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { DelegationPage } from './DelegationPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let transport: FixtureTransport;

beforeEach(async context => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    transport = new FixtureTransport();
    await transport.command({
        type: 'settings.setDelegation',
        requestId: 'request-initial',
        settings: {
            research: [{ kind: 'model', engine: 'retired-provider', model: 'old-model' }],
            ...(context.task.name.includes('legacy hidden') && {
                profiles: [
                    {
                        id: 'review',
                        label: 'Review',
                        description: '',
                        deny: { categories: ['git'], tools: ['lock_acquire'], claude: ['shell', 'edits', 'web'] },
                    },
                ],
            }),
            ...(context.task.name.includes('legacy partial') && {
                profiles: [
                    { id: 'review', label: 'Review', description: '', deny: { tools: ['task_get', 'chat_tell'] } },
                ],
            }),
        },
    });
    store = new RootStore(transport, { storage: undefined });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <StrictMode>
                    <DelegationPage />
                </StrictMode>
            </RootStoreProvider>
        )
    );
    await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
    await vi.waitFor(() =>
        expect(
            [...container.querySelectorAll('button')].find(
                button => button.getAttribute('aria-label') === 'Configure Research'
            )
        ).not.toBeNull()
    );
});

afterEach(async () => {
    await act(async () => {
        for (const modal of Modal.opened) await modal.close(false);
        root.unmount();
    });
    vi.restoreAllMocks();
    container.remove();
    store.dispose();
});

const pressStart = async (element: Element) =>
    act(async () => {
        element.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    });

const pressEnd = async (element: Element) =>
    act(async () => {
        element.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
    });

const press = async (element: Element) => {
    await pressStart(element);
    await pressEnd(element);
};

const button = (name: string) =>
    [...document.querySelectorAll('button')].find(
        element => element.getAttribute('aria-label') === name || element.textContent?.trim() === name
    )!;
const openCode = () => press(button('Configure Code'));
const saveRole = () => press(button('Save role'));
const draftModels = () => document.querySelectorAll('[aria-label^="Remove Code model"]');

describe('delegation settings', () => {
    it('removes and restores built-in roles while keeping Default', async () => {
        const removeButton = () =>
            [...document.querySelectorAll('button')].find(button => button.textContent?.includes('Remove'))!;
        expect(button('Configure QA')).toBeDefined();
        expect(button('Configure Design')).toBeDefined();
        await press(button('Configure Default'));
        expect(removeButton()).toBeUndefined();
        await press(button('Cancel'));

        await press(button('Configure Advisor'));
        const trigger = document.querySelector('[aria-label="Advisor: Add model"]')!;
        await press(trigger);
        const model = document.querySelector<HTMLElement>('[role="option"][data-model-id]')!;
        const modelId = model.dataset.modelId;
        await press(model);
        await press(trigger);
        await saveRole();
        expect((await transport.getRootSnapshot()).delegation?.profiles).toContainEqual(
            expect.objectContaining({ id: 'advisor', models: [expect.objectContaining({ model: modelId })] })
        );
        await press(button('Configure Advisor'));
        const remove = removeButton();
        await press(remove);
        await press(remove);
        await vi.waitFor(async () => {
            expect((await transport.getRootSnapshot()).delegation?.removedBuiltinRoles).toEqual(['advisor']);
            expect(button('Configure Advisor')).toBeUndefined();
        });
        await press(button('Configure Research'));
        const removeResearch = removeButton();
        await press(removeResearch);
        await press(removeResearch);
        await vi.waitFor(async () => {
            expect((await transport.getRootSnapshot()).delegation?.removedBuiltinRoles).toEqual([
                'advisor',
                'research',
            ]);
            expect(button('Configure Research')).toBeUndefined();
        });
        await press(button('Restore default roles'));
        await vi.waitFor(async () => {
            const settings = (await transport.getRootSnapshot()).delegation;
            expect(settings?.removedBuiltinRoles).toEqual([]);
            expect(settings?.research).toBeUndefined();
            expect(settings?.profiles).toEqual([]);
            expect(button('Configure Advisor')).toBeDefined();
            expect(button('Configure Research')).toBeDefined();
            expect(button('Restore default roles')).toBeUndefined();
        });
    });

    it('creates a custom role and keeps its ID when renamed', async () => {
        const button = (name: string) =>
            [...document.querySelectorAll('button')].find(
                element => element.getAttribute('aria-label') === name || element.textContent?.trim() === name
            )!;
        const name = (value: string) =>
            act(() => {
                const input = document.querySelector<HTMLInputElement>('input[aria-label="Role name"]')!;
                input.focus();
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
        await press(button('Add custom role'));
        expect(Modal.opened).toHaveLength(1);
        expect(container.querySelector('input[aria-label="Role name"]')).toBeNull();
        name('Documentation');
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.profiles?.[0]?.label).toBe('Documentation')
        );
        const id = (await transport.getRootSnapshot()).delegation?.profiles?.[0]?.id;
        await press(button('Configure Documentation'));
        name('Docs');
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.profiles).toEqual([
                expect.objectContaining({ id, label: 'Docs' }),
            ])
        );
    });

    it('saves custom fields and its model pool atomically and confirms removal inside the editor', async () => {
        await press(button('Add custom role'));
        await act(async () => {
            const input = document.querySelector<HTMLInputElement>('[aria-label="Role name"]')!;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Docs');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            const instructions = document.querySelector<HTMLTextAreaElement>('[aria-label="Role instructions"]')!;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
                instructions,
                'Read first'
            );
            instructions.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await press(document.querySelector('[aria-label="Docs: Add model"]')!);
        const row = document.querySelector<HTMLElement>('[role="option"][data-model-id]')!;
        const model = row.dataset.modelId;
        await press(row);
        await press(document.querySelector('[aria-label="Docs: Add model"]')!);
        expect((await transport.getRootSnapshot()).delegation?.profiles).toBeUndefined();
        await saveRole();
        expect((await transport.getRootSnapshot()).delegation?.profiles).toEqual([
            expect.objectContaining({
                label: 'Docs',
                instructions: 'Read first',
                models: [expect.objectContaining({ model })],
            }),
        ]);
        expect([...container.querySelectorAll('button')].some(button => button.textContent?.includes('Remove'))).toBe(
            false
        );
        await press(button('Configure Docs'));
        const remove = [...document.querySelectorAll('button')].find(button => button.textContent?.includes('Remove'))!;
        await press(remove);
        expect((await transport.getRootSnapshot()).delegation?.profiles).toHaveLength(1);
        await press(remove);
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.profiles).toEqual([]));
    });

    it('discards the model draft when the role dialog is closed', async () => {
        await openCode();
        const trigger = document.querySelector('[aria-label="Code: Add model"]')!;
        await press(trigger);
        await press(document.querySelector('[role="option"][data-model-id]')!);
        await press(trigger);
        await act(async () => {
            await Modal.opened[0].close();
        });
        await openCode();
        expect(draftModels()).toHaveLength(0);
        expect((await transport.getRootSnapshot()).delegation?.code).toBeUndefined();
    });

    it('denies Clowdy tools for a built-in role and clears the denial again', async () => {
        const button = (name: string) =>
            [...document.querySelectorAll('button')].find(
                element => element.getAttribute('aria-label') === name || element.textContent?.trim() === name
            )!;
        const box = (label: string) =>
            [...document.querySelectorAll('label')]
                .find(element => element.textContent?.trim() === label)!
                .querySelector('input')!;
        const research = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'research');
        await press(button('Configure Research'));
        expect(box('Allow tasks').checked).toBe(true);
        await act(async () => box('Allow tasks').click());
        expect(document.body.textContent).not.toContain('task_get');
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toEqual({ categories: ['tasks'] }));
        // The role's model pool stays where it was.
        expect((await transport.getRootSnapshot()).delegation?.research).toEqual([
            { kind: 'model', engine: 'retired-provider', model: 'old-model' },
        ]);
        await press(button('Configure Research'));
        expect(box('Allow tasks').checked).toBe(false);
        await act(async () => box('Allow tasks').click());
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toBeUndefined());
        expect((await research())?.label).toBe('Research');
    });

    it('preserves legacy partial denials until their category is explicitly toggled', async () => {
        await press(button('Configure Review'));
        const tasks = () =>
            [...document.querySelectorAll('label')]
                .find(label => label.textContent?.trim() === 'Allow tasks')!
                .querySelector('input')!;
        expect(tasks().checked).toBe(false);
        expect(document.body.textContent).toContain('Some commands are blocked by existing settings');
        await saveRole();
        expect(
            (await transport.getRootSnapshot()).delegation?.profiles?.find(role => role.id === 'review')?.deny
        ).toEqual({ tools: ['task_get', 'chat_tell'] });
        await press(button('Configure Review'));
        await act(async () => tasks().click());
        expect(tasks().checked).toBe(true);
        await saveRole();
        expect(
            (await transport.getRootSnapshot()).delegation?.profiles?.find(role => role.id === 'review')?.deny
        ).toEqual({ tools: ['chat_tell'] });
    });

    it('denies Claude Code tools apart from Clowdy tools and says other agents are not restricted', async () => {
        const button = (name: string) =>
            [...document.querySelectorAll('button')].find(
                element => element.getAttribute('aria-label') === name || element.textContent?.trim() === name
            )!;
        const box = (label: string) =>
            [...document.querySelectorAll('label')]
                .find(element => element.textContent?.trim() === label)!
                .querySelector('input')!;
        const research = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'research');
        await press(button('Configure Research'));
        expect(
            document.querySelectorAll('[role="group"][aria-label="Claude Code tools"] [role="switch"]')
        ).toHaveLength(1);
        expect(document.querySelectorAll('[role="group"][aria-label="Clowdy commands"] [role="switch"]')).toHaveLength(
            5
        );
        expect(box('Enable sub-agents').checked).toBe(true);
        expect(document.body.textContent).toContain('Claude Code only');
        expect(document.body.textContent).toContain('This is not a sandbox');
        await act(async () => box('Enable sub-agents').click());
        await act(async () => box('Allow tasks').click());
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await research())?.deny).toEqual({ categories: ['tasks'], claude: ['subagents'] })
        );
        // Clearing the Clowdy tools keeps the Claude Code denial, and clearing that too leaves the role unrestricted.
        await press(button('Configure Research'));
        expect(box('Enable sub-agents').checked).toBe(false);
        await act(async () => box('Allow tasks').click());
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toEqual({ claude: ['subagents'] }));
        await press(button('Configure Research'));
        await act(async () => box('Enable sub-agents').click());
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toBeUndefined());
    });

    it('chooses agent context per supported agent, inherits by default and names agents without choices', async () => {
        const box = (label: string, group?: string) =>
            [...document.querySelectorAll(group ? `[role="group"][aria-label="${group}"] label` : 'label')]
                .find(element => element.textContent?.trim() === label)
                ?.querySelector('input');
        const research = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'research');
        await press(button('Configure Research'));
        const section = document.querySelector('[role="group"][aria-label="Agent context"]')!;
        expect(section.querySelector('[role="group"][aria-label="Claude Code context"]')).not.toBeNull();
        expect(section.querySelector('[role="group"][aria-label="Codex context"]')).not.toBeNull();
        // Agents that cannot apply a choice are named, not offered switches.
        expect(section.textContent).toContain('load their usual context');
        expect(section.querySelector('[role="group"][aria-label="Cursor context"]')).toBeNull();
        // Everything is inherited until chosen.
        expect(box('Include skill list', 'Codex context')!.checked).toBe(true);
        expect(box('Load all selectable MCP servers', 'Codex context')!.checked).toBe(true);
        expect(box('Load your MCP servers', 'Claude Code context')!.checked).toBe(true);
        expect(box('docs')).toBeUndefined();

        await act(async () => box('Include skill list', 'Codex context')!.click());
        await act(async () => box('Load all selectable MCP servers', 'Codex context')!.click());
        expect(section.textContent).toContain('Clowdy’s own server stays on');
        expect(section.textContent).toContain('CODEX_CONFIG, plugins or project configuration stay unchanged');
        await act(async () => box('search', 'Codex MCP servers')!.click());
        await act(async () => box('Load your MCP servers', 'Claude Code context')!.click());
        expect(section.textContent).toContain('Only Clowdy’s own server is loaded');
        await saveRole();
        await vi.waitFor(async () =>
            expect((await research())?.context).toEqual({
                codex: { skillCatalog: false, mcpServers: ['search'] },
                claude: { mcpServers: [] },
            })
        );

        // Turning each choice back on inherits again, and a role with no choice saves none.
        await press(button('Configure Research'));
        expect(box('search', 'Codex MCP servers')!.checked).toBe(true);
        expect(box('docs', 'Codex MCP servers')!.checked).toBe(false);
        await act(async () => box('Include skill list', 'Codex context')!.click());
        await act(async () => box('Load all selectable MCP servers', 'Codex context')!.click());
        await act(async () => box('Load your MCP servers', 'Claude Code context')!.click());
        await saveRole();
        await vi.waitFor(async () => expect((await research())?.context).toBeUndefined());
    });

    it('keeps legacy hidden restrictions visible until explicitly cleared', async () => {
        await press(button('Configure Review'));
        const toggle = (label: string) =>
            [...document.querySelectorAll('label')]
                .find(element => element.textContent?.trim() === label)!
                .querySelector('input')!;
        for (const label of [
            'Allow worktree and Git',
            'Allow board and locks',
            'Enable shell',
            'Enable file edits',
            'Enable web fetch and search',
        ]) {
            expect(toggle(label).checked).toBe(false);
            await act(async () => toggle(label).click());
        }
        await saveRole();
        expect(
            (await transport.getRootSnapshot()).delegation?.profiles?.find(role => role.id === 'review')?.deny
        ).toBeUndefined();
    });

    it('saves the worker limit for new workflows', async () => {
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent workers"]')!;
        expect(input.value).toBe('8');
        await act(async () => {
            input.focus();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
        });
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).workflowMaxConcurrentAgents).toBe(9));
    });

    it('restores the worker limit when saving fails', async () => {
        vi.spyOn(store, 'command').mockResolvedValue({
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        });
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent workers"]')!;
        await act(async () => {
            input.focus();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
        });
        await vi.waitFor(() => expect(input.value).toBe('8'));
        expect((await transport.getRootSnapshot()).workflowMaxConcurrentAgents).toBe(8);
    });

    it('saves an adjusted thread limit alongside the chosen roles', async () => {
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Active threads"]')!;
        expect(input.value).toBe('30');
        await act(async () => {
            input.focus();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
        });
        await vi.waitFor(async () =>
            expect(await transport.getRootSnapshot()).toMatchObject({
                threadLimits: { maxActiveThreads: 31 },
                delegation: { research: [{ kind: 'model', engine: 'retired-provider', model: 'old-model' }] },
            })
        );
    });

    it('restores a thread limit when saving fails', async () => {
        vi.spyOn(store, 'command').mockResolvedValue({
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        });
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Active threads"]')!;
        await act(async () => {
            input.focus();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
        });
        await vi.waitFor(() => expect(input.value).toBe('30'));
        expect((await transport.getRootSnapshot()).threadLimits?.maxActiveThreads).toBe(30);
    });

    it('opens the list directly, persists a model and effort, then inherits', async () => {
        await openCode();
        const trigger = document.querySelector('[aria-label^="Code: Add model"]')!;
        await press(trigger);
        const dialog = document.querySelector('[role="dialog"][aria-label="Model and reasoning effort"]')!;
        const list = dialog.querySelector<HTMLElement>('[class*="listLayer"]')!;
        expect(list.hasAttribute('inert')).toBe(false);
        expect(dialog.querySelector('[role="slider"]')!.getAttribute('aria-disabled')).toBe('true');
        const alternatives = [...list.querySelectorAll('[role="option"][data-alternative]')];
        expect(alternatives).toHaveLength(0);
        const first = list.querySelector<HTMLElement>('[role="option"][data-model-id]')!;
        const model = first.dataset.modelId;
        const engine = first.dataset.engine;
        await pressStart(first);
        expect((await transport.getRootSnapshot()).delegation?.code).toBeUndefined();
        expect(dialog.querySelector('[role="slider"]')!.getAttribute('aria-disabled')).toBe('true');
        await pressEnd(first);
        expect(draftModels()).toHaveLength(1);
        expect((await transport.getRootSnapshot()).delegation?.code).toBeUndefined();
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
        const slider = dialog.querySelector<HTMLElement>('[role="slider"]')!;
        expect(slider).not.toBeNull();
        await act(async () => slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        const effort = slider.getAttribute('aria-valuetext')!.toLowerCase();
        expect(draftModels()).toHaveLength(1);
        await press(trigger);
        await saveRole();
        expect((await transport.getRootSnapshot()).delegation?.code).toMatchObject([
            { kind: 'model', model, engine, effort },
        ]);
        await openCode();
        await press(document.querySelector('[aria-label^="Remove Code model"]')!);
        await saveRole();
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.code).toEqual([]));
    });

    it('adds distinct models, does not duplicate an identical model, and replaces a chip', async () => {
        await openCode();
        const trigger = document.querySelector('[aria-label="Code: Add model"]')!;
        const rows = () => [
            ...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"][data-model-id]'),
        ];
        await press(trigger);
        const first = rows()[0];
        const firstId = first.dataset.modelId;
        await press(first);
        expect(draftModels()).toHaveLength(1);
        await press(trigger);
        await press(trigger);
        await press(rows().find(row => row.dataset.modelId === firstId)!);
        expect(draftModels()).toHaveLength(1);
        const second = rows().find(row => row.dataset.modelId !== firstId)!;
        const secondId = second.dataset.modelId;
        await press(second);
        expect(draftModels()).toHaveLength(2);
        await press(trigger);

        const chip = document.querySelector('[aria-label^="Code selection:"]')!;
        await press(chip);
        const third = rows().find(row => row.dataset.modelId !== firstId && row.dataset.modelId !== secondId)!;
        const thirdId = third.dataset.modelId;
        await press(third);
        await press(chip);
        await saveRole();
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.code?.map(model => model.model)).toEqual([
                thirdId,
                secondId,
            ])
        );
    });

    it('saves the final draft effort in one pending role save', async () => {
        const original = store.command.bind(store);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        let first = true;
        vi.spyOn(store, 'command').mockImplementation(async command => {
            if (command.type === 'settings.setDelegation' && first) {
                first = false;
                await gate;
            }
            return original(command);
        });
        await openCode();
        await press(document.querySelector('[aria-label^="Code: Add model"]')!);
        const dialog = document.querySelector('[role="dialog"][aria-label="Model and reasoning effort"]')!;
        await press(dialog.querySelector('[role="option"][data-model-id]')!);
        const slider = dialog.querySelector<HTMLElement>('[role="slider"]')!;
        await act(async () => slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        const effort = slider.getAttribute('aria-valuetext')!.toLowerCase();
        await press(document.querySelector('[aria-label^="Code: Add model"]')!);
        await saveRole();
        await act(async () => release());
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.code).toMatchObject([{ kind: 'model', effort }])
        );
    });

    it('keeps a newer choice when a failed save is still reloading', async () => {
        const snapshot = await transport.getRootSnapshot();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const read = vi.spyOn(transport, 'getRootSnapshot').mockImplementationOnce(async () => {
            await gate;
            return snapshot;
        });
        const original = store.command.bind(store);
        let first = true;
        vi.spyOn(store, 'command').mockImplementation(async command => {
            if (command.type === 'settings.setDelegation' && first) {
                first = false;
                return { ok: false, requestId: 'unsent', error: { code: 'unavailable', message: 'Offline' } };
            }
            return original(command);
        });
        await openCode();
        const trigger = document.querySelector('[aria-label^="Code: Add model"]')!;
        await press(trigger);
        await press(document.querySelector('[role="dialog"] [role="option"][data-model-id]')!);
        await press(trigger);
        await saveRole();
        await vi.waitFor(() => expect(read).toHaveBeenCalled());
        await openCode();
        await press(document.querySelector('[aria-label^="Remove Code model"]')!);
        await saveRole();
        await act(async () => release());
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.code).toEqual([]));
        await openCode();
        expect(document.querySelector('[aria-label="Code: Add model"]')).not.toBeNull();
    });

    it('restores the last saved choice when saving and reloading both fail', async () => {
        vi.spyOn(store, 'command').mockResolvedValue({
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        });
        vi.spyOn(transport, 'getRootSnapshot').mockRejectedValue(new Error('Offline'));
        await openCode();
        const trigger = document.querySelector('[aria-label^="Code: Add model"]')!;
        await press(trigger);
        await press(document.querySelector('[role="dialog"] [role="option"][data-model-id]')!);
        await press(trigger);
        await saveRole();
        await openCode();
        await vi.waitFor(() => expect(document.querySelector('[aria-label^="Remove Code model"]')).toBeNull());
    });

    it('summarizes saved models and keeps editing and warnings in the dialog', async () => {
        expect(container.querySelector('[aria-label*="Add model"]')).toBeNull();
        expect(container.textContent).toContain('old-model');
        expect(container.textContent).toContain('Inherited from default');
        await press(button('Configure Research'));
        expect(document.body.textContent).toContain('A selected provider is unavailable or switched off');
        await press(document.querySelector('[aria-label^="Remove Research model"]')!);
        await press(button('Cancel'));
        await press(button('Configure Research'));
        expect(document.querySelector('[aria-label^="Remove Research model"]')).not.toBeNull();
        expect((await transport.getRootSnapshot()).delegation?.research).toEqual([
            { kind: 'model', engine: 'retired-provider', model: 'old-model' },
        ]);
    });

    it('saves a usage threshold change alongside role pools', async () => {
        const input = container.querySelector<HTMLInputElement>('input[aria-label="Reduce usage at"]')!;
        expect(input.value).toBe('80');
        await act(async () => {
            input.focus();
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
        });
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation).toMatchObject({
                reduceUsageAt: 81,
                research: [{ kind: 'model', model: 'old-model' }],
            })
        );
    });
});

it('keeps the three delegation switches independent and persists each choice', async () => {
    const control = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    await vi.waitFor(() => expect(control('Native workflows')).not.toBeNull());
    expect(control('Clowdy workflows').checked).toBe(true);
    expect(control('Native workflows').checked).toBe(false);
    expect(control('Native subagents').checked).toBe(true);
    await act(async () => control('Clowdy workflows').click());
    await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.clowdyWorkflows).toBe(false));
    expect(control('Native subagents').checked).toBe(true);
    await act(async () => control('Native workflows').click());
    await vi.waitFor(() => expect(control('Native workflows').checked).toBe(true));
    expect(control('Clowdy workflows').checked).toBe(false);
    expect(control('Native subagents').checked).toBe(true);
    await act(async () => control('Native subagents').click());
    await vi.waitFor(() => expect(control('Native subagents').checked).toBe(false));
    expect(control('Native workflows').checked).toBe(true);
});
