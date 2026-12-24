// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { SubtasksSection, type SubtasksSectionProps } from './SubtasksSection';
import { memoryStorage } from './screenHarness';
import { DEPTH_LIMIT_HINT } from './taskTree';

import type { Task, TaskStatus } from '@clowdy/protocol';
import type { TaskDraft } from './taskDraft';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STATUSES: TaskStatus[] = [
    { id: 'todo', name: 'To do', category: 'todo' },
    { id: 'active', name: 'In progress', category: 'active' },
    { id: 'done', name: 'Done', category: 'done' },
] as TaskStatus[];

const task = (number: number, title: string, statusId: string): Task =>
    ({ id: `t-${number}`, key: `CAR-${number}`, number, title, statusId }) as Task;

let container: HTMLDivElement;
let root: Root;
let onOpen: ReturnType<typeof vi.fn<(taskId: string) => void>>;
let onCreate: ReturnType<typeof vi.fn<(draft: TaskDraft) => Promise<boolean>>>;
let store: RootStore;

// The card's pills read the project from the store.
const render = (props: Partial<SubtasksSectionProps> = {}) =>
    act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <ProjectProvider value={store.selectedProject!}>
                    <SubtasksSection
                        task={{ id: 't-1', key: 'CAR-1' }}
                        subtasks={[
                            task(2, 'First step', 'todo'),
                            task(3, 'Second step', 'active'),
                            task(4, 'Third step', 'done'),
                        ]}
                        rollUp={{ done: 1, total: 3 }}
                        statuses={STATUSES}
                        canHaveChildren
                        onOpen={onOpen}
                        onCreate={onCreate}
                        {...props}
                    />
                </ProjectProvider>
            </RootStoreProvider>
        )
    );

const rows = () => [...container.querySelectorAll<HTMLElement>('[role="row"]:not([data-key="create-subtask"])')];

beforeEach(async () => {
    onOpen = vi.fn();
    onCreate = vi.fn(async () => true);
    store = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    store.dispose();
    container.remove();
});

const card = () => container.querySelector<HTMLElement>('[data-task-composer]');
const title = () => card()!.querySelector<HTMLInputElement>('input[aria-label="Title"]')!;

async function typeTitle(text: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title(), text);
        title().dispatchEvent(new Event('input', { bubbles: true }));
    });
}

const key = (target: Element, init: KeyboardEventInit) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    });

const openCard = () => act(async () => container.querySelector<HTMLElement>('[data-key="create-subtask"]')!.click());

describe('SubtasksSection', () => {
    it('lists the tasks as it is given them, each with its key and title and the icon of its status', async () => {
        await render();

        expect(rows().map(row => row.textContent)).toEqual([
            'CAR-2  First step',
            'CAR-3  Second step',
            'CAR-4  Third step',
        ]);
        expect(rows().every(row => row.querySelector('[data-tone]') !== null)).toBe(true);
    });

    it('keeps the keys aligned for a task whose status the workflow no longer has', async () => {
        await render({ subtasks: [task(2, 'Orphan', 'gone')] });

        expect(rows()[0].querySelector('[data-tone]')).toBeNull();
        expect(rows()[0].textContent).toBe('CAR-2  Orphan');
    });

    it('opens a task by its row', async () => {
        await render();
        await act(async () => rows()[1].click());

        expect(onOpen).toHaveBeenCalledExactlyOnceWith('t-3');
    });

    it('says the work done in the header, and nothing when no task counts', async () => {
        await render();

        expect(container.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('1 of 3 sub-tasks done');

        await render({ rollUp: undefined });

        expect(container.querySelector('[role="img"]')).toBeNull();
    });

    it('says there are no sub-tasks yet for a task with nothing inside it, with no work done in the header and the button still there', async () => {
        await render({ subtasks: [], rollUp: undefined });

        expect(container.querySelectorAll('[role="row"]')).toHaveLength(1);
        expect(rows()).toEqual([]);
        expect(container.querySelector('[role="img"]')).toBeNull();

        await openCard();

        expect(card()).not.toBeNull();
    });

    it('does not say there are none for a task that has some', async () => {
        await render();

        expect(container.textContent).not.toContain('No sub-tasks yet');
    });

    it('opens the sub-task card in place of its button, under the list, with the keyboard in its title', async () => {
        await render();
        await openCard();

        expect(card()).not.toBeNull();
        expect(container.querySelector('[data-key="create-subtask"]')).toBeNull();
        expect(document.activeElement).toBe(title());
    });

    it('creates the sub-task from the card, then empties it for the next one with the properties kept', async () => {
        await render();
        await openCard();
        await typeTitle('Refund to a gift card');
        await key(title(), { key: 'Enter', metaKey: true });

        expect(onCreate).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ title: 'Refund to a gift card', parentId: 't-1' })
        );
        expect(card()).not.toBeNull();
        expect(title().value).toBe('');
        expect(document.activeElement).toBe(title());
    });

    it('keeps the words in the card when the daemon refuses the sub-task', async () => {
        onCreate.mockResolvedValue(false);
        await render();
        await openCard();
        await typeTitle('Too deep');
        await key(title(), { key: 'Enter', ctrlKey: true });

        expect(title().value).toBe('Too deep');
    });

    it('does not create a sub-task with no title', async () => {
        await render();
        await openCard();
        await key(title(), { key: 'Enter', metaKey: true });

        expect(onCreate).not.toHaveBeenCalled();
    });

    it('closes the card on Escape and Cancel, and gives the keyboard back to New sub-task', async () => {
        await render();
        await openCard();
        await key(title(), { key: 'Escape' });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 30));
        });

        expect(card()).toBeNull();
        expect(document.activeElement).toBe(container.querySelector('[data-key="create-subtask"]'));

        await openCard();
        await act(async () =>
            [...card()!.querySelectorAll('button')].find(button => button.textContent === 'Cancel')!.click()
        );

        expect(card()).toBeNull();
    });

    it('does not carry an open card over to the next task the panel shows', async () => {
        await render();
        await openCard();
        await render({ task: { id: 't-2', key: 'CAR-2' } });

        expect(card()).toBeNull();
    });

    it('turns the button off at the last level and says why, on a stand-in that has the focus', async () => {
        await render({ subtasks: [], rollUp: undefined, canHaveChildren: false });

        const row = container.querySelector<HTMLElement>('[data-key="create-subtask"]')!;
        expect(row.getAttribute('aria-disabled')).toBe('true');
        expect(row.textContent).toContain(DEPTH_LIMIT_HINT);
        await act(async () => row.click());
        expect(card()).toBeNull();
    });

    it('drops the grid list when opening the card with no sub-tasks and styles Create as contrast', async () => {
        await render({ subtasks: [], rollUp: undefined });

        expect(container.querySelector('[role="grid"]')).not.toBeNull();
        await openCard();

        expect(container.querySelector('[role="grid"]')).toBeNull();
        const createButton = [...card()!.querySelectorAll('button')].find(button => button.textContent === 'Create')!;
        expect(createButton.getAttribute('data-color')).toBe('contrast');
    });
});
