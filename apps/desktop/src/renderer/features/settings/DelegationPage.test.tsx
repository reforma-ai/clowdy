// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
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

beforeEach(async () => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    transport = new FixtureTransport();
    await transport.command({
        type: 'settings.setDelegation',
        requestId: 'request-initial',
        settings: {
            research: [{ kind: 'model', engine: 'retired-provider', model: 'old-model' }],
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
                <DelegationPage />
            </RootStoreProvider>
        )
    );
    await vi.waitFor(() => expect(store.agentsStatus).toBe('ready'));
    await vi.waitFor(() => expect(container.querySelector('[aria-label^="Research selection:"]')).not.toBeNull());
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

describe('delegation settings', () => {
    it('creates a custom role and keeps its ID when renamed', async () => {
        const button = (name: string) =>
            [...document.querySelectorAll('button')].find(element => element.textContent?.trim() === name)!;
        const name = (value: string) =>
            act(() => {
                const input = document.querySelector<HTMLInputElement>('input[aria-label="Role name"]')!;
                input.focus();
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
                input.dispatchEvent(new Event('input', { bubbles: true }));
            });
        await press(button('Add role'));
        expect(Modal.opened).toHaveLength(1);
        expect(container.querySelector('input[aria-label="Role name"]')).toBeNull();
        name('Documentation');
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.profiles?.[0]?.label).toBe('Documentation')
        );
        const id = (await transport.getRootSnapshot()).delegation?.profiles?.[0]?.id;
        await press(button('Edit Documentation'));
        name('Docs');
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.profiles).toEqual([
                expect.objectContaining({ id, label: 'Docs' }),
            ])
        );
    });

    it('denies Clowdy tools for a built-in role and clears the denial again', async () => {
        const button = (name: string) =>
            [...document.querySelectorAll('button')].find(element => element.textContent?.trim() === name)!;
        const box = (label: string) =>
            [...document.querySelectorAll('label')]
                .find(element => element.textContent?.trim() === label)!
                .querySelector('input')!;
        const research = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'research');
        await press(button('Edit Research'));
        expect(box('Tasks').checked).toBe(false);
        await act(async () => box('Tasks').click());
        await act(async () => box('chat_tell').click());
        expect(box('task_get').checked).toBe(true);
        expect(box('task_get').disabled).toBe(true);
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await research())?.deny).toEqual({ categories: ['tasks'], tools: ['chat_tell'] })
        );
        // The role's model pool stays where it was.
        expect((await transport.getRootSnapshot()).delegation?.research).toEqual([
            { kind: 'model', engine: 'retired-provider', model: 'old-model' },
        ]);
        await press(button('Edit Research'));
        expect(box('Tasks').checked).toBe(true);
        await act(async () => box('Tasks').click());
        await act(async () => box('chat_tell').click());
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toBeUndefined());
        expect((await research())?.label).toBe('Research');
    });

    it('denies Claude Code tools apart from Clowdy tools and says other agents are not restricted', async () => {
        const button = (name: string) =>
            [...document.querySelectorAll('button')].find(element => element.textContent?.trim() === name)!;
        const box = (label: string) =>
            [...document.querySelectorAll('label')]
                .find(element => element.textContent?.trim() === label)!
                .querySelector('input')!;
        const research = async () =>
            (await transport.getRootSnapshot()).delegation?.profiles?.find(profile => profile.id === 'research');
        await press(button('Edit Research'));
        expect(document.body.textContent).toContain('Codex and other agents have no such setting');
        expect(document.body.textContent).toContain('This is not a sandbox');
        await act(async () => box('Shell').click());
        await act(async () => box('Tasks').click());
        await press(button('Save role'));
        await vi.waitFor(async () =>
            expect((await research())?.deny).toEqual({ categories: ['tasks'], claude: ['shell'] })
        );
        // Clearing the Clowdy tools keeps the Claude Code denial, and clearing that too leaves the role unrestricted.
        await press(button('Edit Research'));
        expect(box('Shell').checked).toBe(true);
        await act(async () => box('Tasks').click());
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toEqual({ claude: ['shell'] }));
        await press(button('Edit Research'));
        await act(async () => box('Shell').click());
        await press(button('Save role'));
        await vi.waitFor(async () => expect((await research())?.deny).toBeUndefined());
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
        const trigger = container.querySelector('[aria-label^="Code: Add model"]')!;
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
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.code).toMatchObject([
                { kind: 'model', model, engine },
            ])
        );
        expect(document.querySelector('[role="dialog"]')).not.toBeNull();
        const slider = dialog.querySelector<HTMLElement>('[role="slider"]')!;
        expect(slider).not.toBeNull();
        await act(async () => slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        const effort = slider.getAttribute('aria-valuetext')!.toLowerCase();
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.code).toMatchObject([
                {
                    kind: 'model',
                    model,
                    engine,
                    effort,
                },
            ])
        );
        await press(trigger);
        await press(container.querySelector('[aria-label^="Remove Code model"]')!);
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.code).toEqual([]));
    });

    it('adds distinct models, does not duplicate an identical model, and replaces a chip', async () => {
        const trigger = container.querySelector('[aria-label="Code: Add model"]')!;
        const rows = () => [
            ...document.querySelectorAll<HTMLElement>('[role="dialog"] [role="option"][data-model-id]'),
        ];
        await press(trigger);
        const first = rows()[0];
        const firstId = first.dataset.modelId;
        await press(first);
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.code).toHaveLength(1));
        await press(trigger);
        await press(trigger);
        await press(rows().find(row => row.dataset.modelId === firstId)!);
        expect((await transport.getRootSnapshot()).delegation?.code).toHaveLength(1);
        const second = rows().find(row => row.dataset.modelId !== firstId)!;
        const secondId = second.dataset.modelId;
        await press(second);
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.code).toHaveLength(2));
        await press(trigger);

        const chip = container.querySelector('[aria-label^="Code selection:"]')!;
        await press(chip);
        const third = rows().find(row => row.dataset.modelId !== firstId && row.dataset.modelId !== secondId)!;
        const thirdId = third.dataset.modelId;
        await press(third);
        await vi.waitFor(async () =>
            expect((await transport.getRootSnapshot()).delegation?.code?.map(model => model.model)).toEqual([
                thirdId,
                secondId,
            ])
        );
    });

    it('saves an effort change made while the model selection is still saving', async () => {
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
        await press(container.querySelector('[aria-label^="Code: Add model"]')!);
        const dialog = document.querySelector('[role="dialog"]')!;
        await press(dialog.querySelector('[role="option"][data-model-id]')!);
        const slider = dialog.querySelector<HTMLElement>('[role="slider"]')!;
        await act(async () => slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })));
        const effort = slider.getAttribute('aria-valuetext')!.toLowerCase();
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
        const trigger = container.querySelector('[aria-label^="Code: Add model"]')!;
        await press(trigger);
        await press(document.querySelector('[role="dialog"] [role="option"][data-model-id]')!);
        await vi.waitFor(() => expect(read).toHaveBeenCalled());
        await press(trigger);
        await press(container.querySelector('[aria-label^="Remove Code model"]')!);
        await act(async () => release());
        await vi.waitFor(async () => expect((await transport.getRootSnapshot()).delegation?.code).toEqual([]));
        expect(trigger.getAttribute('aria-label')).toBe('Code: Add model');
    });

    it('restores the last saved choice when saving and reloading both fail', async () => {
        vi.spyOn(store, 'command').mockResolvedValue({
            ok: false,
            requestId: 'unsent',
            error: { code: 'unavailable', message: 'Offline' },
        });
        vi.spyOn(transport, 'getRootSnapshot').mockRejectedValue(new Error('Offline'));
        const trigger = container.querySelector('[aria-label^="Code: Add model"]')!;
        await press(trigger);
        await press(document.querySelector('[role="dialog"] [role="option"][data-model-id]')!);
        await vi.waitFor(() => expect(container.querySelector('[aria-label^="Remove Code model"]')).toBeNull());
    });

    it('shows all roles and calls out a saved provider that is unavailable', () => {
        expect(
            ['Default', 'Research', 'Code', 'Review'].map(
                role => !!container.querySelector(`[aria-label^="${role}: Add model"]`)
            )
        ).toEqual([true, true, true, true]);
        expect(container.textContent).toContain('A selected provider is unavailable or switched off');
        expect(container.textContent).toContain('old-model');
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

    it('sets native subagents globally through the daemon', async () => {
        const command = vi.spyOn(store, 'command');
        const toggle = container.querySelector<HTMLInputElement>('input[aria-label="Enable native subagents"]')!;
        expect(toggle.checked).toBe(true);
        await act(async () => toggle.click());
        await vi.waitFor(() =>
            expect(command).toHaveBeenCalledWith({ type: 'agents.setSharedSetting', id: 'subagents', enabled: false })
        );
        await vi.waitFor(() => expect(toggle.checked).toBe(false));
    });
});
