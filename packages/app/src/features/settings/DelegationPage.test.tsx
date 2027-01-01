// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveChannelConfig } from '../../daemon/channelConfig';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { DelegationPage } from './DelegationPage';

import type { DelegationContext } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LEGACY_CONTEXT: DelegationContext = {
    codex: { skillCatalog: false, mcpServers: ['docs'] },
    claude: { mcpServers: [] },
};
const boxIn = (scope: string, label: string) =>
    [...document.querySelectorAll(`${scope} label`)]
        .find(element => element.textContent?.trim() === label)!
        .querySelector('input')!;
const contextBox = (label: string) => boxIn('[role="group"][aria-label="Agent context"]', label);
let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let transport: FixtureTransport;

beforeEach(async context => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    // The question about a removal is anchored to the role's dialog. Happy DOM gives it no layout box.
    const bounds = new DOMRect(0, 0, 320, 240);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(bounds);
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([bounds] as unknown as DOMRectList);
    transport = new FixtureTransport();
    if (context.task.name.includes('an older daemon')) {
        const getSnapshot = transport.getRootSnapshot.bind(transport);
        vi.spyOn(transport, 'getRootSnapshot').mockImplementation(async () => ({
            ...(await getSnapshot()),
            runConcurrency: undefined,
        }));
    }
    if (context.task.name.includes('an older relay')) {
        transport.capabilities = {
            ...resolveChannelConfig({}).capabilities,
            runConcurrencySettings: false,
        };
    }
    if (context.task.name.includes('at the device process limit')) {
        await transport.command({ type: 'settings.setRunConcurrency', key: 'maxRuns', value: 24 });
        await transport.command({ type: 'settings.setRunConcurrency', key: 'maxRunsPerProvider', value: 24 });
    }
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
            ...(context.task.name.includes('legacy context') && {
                profiles: [{ id: 'review', label: 'Review', description: '', context: LEGACY_CONTEXT }],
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
const numberField = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const increment = (input: HTMLInputElement) =>
    act(async () => {
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowUp', bubbles: true }));
    });

/** Answers the question that Remove opened. */
const confirmRemoval = async () => {
    const dialog = await act(() =>
        vi.waitFor(() => {
            const opened = document.querySelector('[role="alertdialog"]');
            if (!opened) throw new Error('The dialog is not open');
            return opened;
        })
    );
    await press([...dialog.querySelectorAll('button')].find(({ textContent }) => textContent === 'Remove')!);
    await act(() => vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull()));
};

describe('delegation settings', () => {
    it('removes and restores built-in roles while keeping Default', async () => {
        const removeButton = () =>
            [...document.querySelectorAll('button')].find(button => button.textContent?.includes('Remove'))!;
        expect(button('Configure QA')).toBeDefined();
        expect(button('Configure Design')).toBeDefined();
        await press(button('Configure Default'));
        expect(removeButton()).toBeUndefined();
        await press(button('Close'));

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
        await press(removeButton());
        await confirmRemoval();
        await vi.waitFor(async () => {
            expect((await transport.getRootSnapshot()).delegation?.removedBuiltinRoles).toEqual(['advisor']);
            expect(button('Configure Advisor')).toBeUndefined();
        });
        await press(button('Configure Research'));
        await press(removeButton());
        await confirmRemoval();
        await vi.waitFor(async () => {
            expect((await transport.getRootSnapshot()).delegation?.removedBuiltinRoles).toEqual([
                'advisor',
                'research',
            ]);
            expect(button('Configure Research')).toBeUndefined();
        });
        const restore = button('Restore default roles');
        expect(restore.getAttribute('data-variant')).toBe('filled');
        expect(restore.parentElement).toBe(button('Add custom role').parentElement);
        await press(restore);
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
        await confirmRemoval();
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

    it('shows Clowdy commands without duplicating Claude Code provider options', async () => {
        await press(button('Configure Research'));
        expect(document.querySelector('[role="group"][aria-label="Claude Code tools"]')).toBeNull();
        expect(document.body.textContent).not.toContain('Enable sub-agents');
        expect(document.querySelectorAll('[role="group"][aria-label="Clowdy commands"] [role="switch"]')).toHaveLength(
            6
        );
    });

    it('chooses agent context with two switches for every supporting agent', async () => {
        const research = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'research');
        await press(button('Configure Research'));
        const section = document.querySelector('[role="group"][aria-label="Agent context"]')!;
        expect(section.querySelectorAll('[role="switch"]')).toHaveLength(2);
        expect(section.textContent).toContain('Supported by Claude Code and Codex');
        expect(section.textContent).toContain('Clowdy’s own server always stays');
        expect(section.textContent).toContain('only the servers in your user config.toml');
        // Everything is loaded until a switch is turned off.
        expect(contextBox('Include Skills list').checked).toBe(true);
        expect(contextBox('Load optional MCP servers').checked).toBe(true);

        await act(async () => contextBox('Include Skills list').click());
        await act(async () => contextBox('Load optional MCP servers').click());
        await saveRole();
        await vi.waitFor(async () =>
            expect(await research()).toMatchObject({ contextPolicy: { skillCatalog: false, mcpServers: false } })
        );
        expect((await research())?.context).toBeUndefined();

        // Turning each back on saves no policy.
        await press(button('Configure Research'));
        await act(async () => contextBox('Include Skills list').click());
        await act(async () => contextBox('Load optional MCP servers').click());
        await saveRole();
        await vi.waitFor(async () => expect((await research())?.contextPolicy).toBeUndefined());
    });

    it('keeps legacy context choices on unrelated edits and clears only the part a switch decides', async () => {
        const review = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'review');
        await press(button('Configure Review'));
        const section = document.querySelector('[role="group"][aria-label="Agent context"]')!;
        expect(contextBox('Include Skills list').checked).toBe(false);
        expect(contextBox('Load optional MCP servers').checked).toBe(false);
        expect(section.textContent).toContain('The skill list is left out for Codex by an earlier setting');
        expect(section.textContent).toContain('Optional MCP servers are limited for Codex and Claude Code');

        // An unrelated edit keeps every legacy restriction.
        await act(async () => boxIn('', 'Allow tasks').click());
        await saveRole();
        await vi.waitFor(async () => expect((await review())?.deny).toEqual({ categories: ['tasks'] }));
        expect((await review())?.context).toEqual(LEGACY_CONTEXT);

        // Turning the skill list on clears that part only; the server choices stay as saved.
        await press(button('Configure Review'));
        await act(async () => contextBox('Include Skills list').click());
        await saveRole();
        await vi.waitFor(async () =>
            expect((await review())?.context).toEqual({ codex: { mcpServers: ['docs'] }, claude: { mcpServers: [] } })
        );
        expect((await review())?.contextPolicy).toBeUndefined();

        // Turning the servers off replaces the per-agent selections with one choice for every agent.
        await press(button('Configure Review'));
        await act(async () => contextBox('Load optional MCP servers').click());
        expect(contextBox('Load optional MCP servers').checked).toBe(true);
        await act(async () => contextBox('Load optional MCP servers').click());
        await saveRole();
        await vi.waitFor(async () => expect((await review())?.contextPolicy).toEqual({ mcpServers: false }));
        expect((await review())?.context).toBeUndefined();
    });

    it('keeps legacy hidden Clowdy restrictions editable without changing Claude denials', async () => {
        await press(button('Configure Review'));
        const toggle = (label: string) =>
            [...document.querySelectorAll('label')]
                .find(element => element.textContent?.trim() === label)!
                .querySelector('input')!;
        expect(document.querySelector('[role="group"][aria-label="Claude Code tools"]')).toBeNull();
        for (const label of ['Allow worktree and Git commands', 'Allow board and locks']) {
            expect(toggle(label).checked).toBe(false);
            await act(async () => toggle(label).click());
        }
        await saveRole();
        expect(
            (await transport.getRootSnapshot()).delegation?.profiles?.find(role => role.id === 'review')?.deny
        ).toEqual({ claude: ['shell', 'edits', 'web'] });
    });

    it.each([
        { label: 'Parallel runs', initial: 12, updated: { maxRuns: 13, maxRunsPerProvider: 6 } },
        { label: 'Parallel runs per provider', initial: 6, updated: { maxRuns: 12, maxRunsPerProvider: 7 } },
    ])('saves the $label device setting without changing the other limit', async ({ label, initial, updated }) => {
        const input = numberField(label);
        expect(input.value).toBe(String(initial));
        await increment(input);
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).runConcurrency).toMatchObject(updated));
    });

    it('restores the provider run limit when saving fails', async () => {
        const command = vi.spyOn(transport, 'command').mockResolvedValue({
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        });
        const input = numberField('Parallel runs per provider');
        await increment(input);
        expect(command).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'settings.setRunConcurrency', key: 'maxRunsPerProvider', value: 7 })
        );
        await vi.waitFor(() => {
            expect(input.disabled).toBe(false);
            expect(input.value).toBe('6');
        });
        expect((await transport.getRootSnapshot()).runConcurrency?.maxRunsPerProvider).toBe(6);
    });

    it('stops increasing both run settings at the device process limit', async () => {
        const command = vi.spyOn(transport, 'command');
        for (const label of ['Parallel runs', 'Parallel runs per provider']) {
            const input = numberField(label);
            expect(input.value).toBe('24');
            await increment(input);
            expect(input.value).toBe('24');
        }
        expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'settings.setRunConcurrency' }));
    });

    it.each(['an older daemon', 'an older relay'])('leaves run limits disabled for %s', () => {
        expect(numberField('Parallel runs').disabled).toBe(true);
        expect(numberField('Parallel runs per provider').disabled).toBe(true);
        expect(numberField('Active threads').disabled).toBe(false);
        expect(container.textContent).toContain('Update this device to change its run limits');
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
        vi.spyOn(store.transport, 'command').mockResolvedValue({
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
        vi.spyOn(store.transport, 'command').mockResolvedValue({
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
        const list = dialog.querySelector<HTMLElement>('[class*="models"]')!;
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
        const original = store.transport.command.bind(store.transport);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        let first = true;
        vi.spyOn(store.transport, 'command').mockImplementation(async command => {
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
        const original = store.transport.command.bind(store.transport);
        let first = true;
        vi.spyOn(store.transport, 'command').mockImplementation(async command => {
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
        vi.spyOn(store.transport, 'command').mockResolvedValue({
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
        const configure = button('Configure Research');
        expect(configure.getAttribute('data-variant')).toBe('filling');
        expect(configure.hasAttribute('data-icon-only')).toBe(true);
        expect(configure.textContent).toBe('');
        await press(configure);
        expect(document.body.textContent).toContain('A selected provider is unavailable or switched off');
        await press(document.querySelector('[aria-label^="Remove Research model"]')!);
        await press(button('Close'));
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

it('persists the parent-provider preference without changing the role pools', async () => {
    const toggle = container.querySelector<HTMLInputElement>(
        'input[aria-label="Prefer same provider as parent chat"]'
    )!;
    expect(toggle.checked).toBe(false);
    await act(async () => toggle.click());
    await vi.waitFor(async () =>
        expect((await transport.getRootSnapshot()).delegation).toEqual({
            preferParentProvider: true,
            research: [{ kind: 'model', engine: 'retired-provider', model: 'old-model' }],
        })
    );
    await act(async () => toggle.click());
    await vi.waitFor(async () =>
        expect((await transport.getRootSnapshot()).delegation?.preferParentProvider).toBe(false)
    );
});

it('shows what reached the device while it is open, and adds an edit to that', async () => {
    const toggle = () =>
        container.querySelector<HTMLInputElement>('input[aria-label="Prefer same provider as parent chat"]')!;
    await vi.waitFor(() => expect(toggle()).not.toBeNull());
    await act(async () => store.primarySession!.setDelegation({ preferParentProvider: true, reduceUsageAt: 60 }));
    expect(toggle().checked).toBe(true);
    await act(async () => toggle().click());
    const saved = { preferParentProvider: false, reduceUsageAt: 60 };
    await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation).toEqual(saved));
    await vi.waitFor(() =>
        expect(JSON.parse(localStorage.getItem('clowdy:devices-delegation') ?? 'null')).toEqual(saved)
    );
});
