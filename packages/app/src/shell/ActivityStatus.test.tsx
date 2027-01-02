// @vitest-environment happy-dom
import { setLocale } from '@clowdy/i18n';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivityStatus } from './ActivityStatus';

import type { ActivityEntry } from '../stores/ActivityStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
    store: {
        selectProject: vi.fn((_id: string, options: { after: () => void }) => options.after()),
        ui: { closeSettings: vi.fn(), forProject: vi.fn(() => ({ openDraftId: state.openDraftId })) },
        activityProjects: [
            { id: 'one', name: 'Clowdy' },
            { id: 'two', name: 'Reforma' },
        ],
        activity: {
            status: 'ready',
            total: 3,
            unreadTotal: 0,
            attentionTotal: 0,
            draftTotal: 0,
            chats: new Map(),
            runs: new Map(),
            spaces: [
                {
                    projectId: 'one',
                    working: true,
                    unread: true,
                    finishedAt: 10,
                    entries: [
                        { id: 'a', chatId: 'chat-one', title: 'Spaces', kind: 'chat', engine: 'codex' },
                        { id: 'b', chatId: 'chat-one', runId: 'run-two', title: 'Research', kind: 'subagent' },
                    ],
                },
                {
                    projectId: 'two',
                    working: true,
                    unread: false,
                    entries: [{ id: 'c', chatId: 'chat-two', title: 'Layout', kind: 'chat' }],
                },
            ],
            open: vi.fn(),
            markSeen: vi.fn(),
        },
    },
    openDraftId: vi.fn(),
}));

vi.mock('../stores', () => ({ useRootStore: () => state.store }));
vi.mock('../shared/ProjectIcon', () => ({ ProjectIcon: () => null }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    state.store.activity.status = 'ready';
    state.store.activity.total = 3;
    state.store.activity.unreadTotal = 0;
    state.store.activity.attentionTotal = 0;
    state.store.activity.draftTotal = 0;
    state.openDraftId.mockClear();
    state.store.selectProject.mockClear();
    state.store.activity.runs.clear();
    state.store.activity.markSeen.mockClear();
    state.store.activity.open.mockClear();
});

afterEach(() => {
    act(() => root.unmount());
    setLocale('en');
    document.body.innerHTML = '';
});

describe('agent activity in the title band', () => {
    it('opens a draft in another space even when no agent is active', async () => {
        state.store.activity.total = 0;
        state.store.activity.draftTotal = 1;
        const entries = state.store.activity.spaces[1].entries as ActivityEntry[];
        const original = entries.splice(0, entries.length, {
            id: 'draft:one',
            chatId: '',
            newDraftId: 'one',
            title: 'Unsent',
            kind: 'chat',
            draft: true,
            draftOnly: true,
        });
        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
            const row = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
                item.textContent?.includes('Unsent')
            )!;
            expect(row.querySelector('[aria-label="Draft"]')).not.toBeNull();
            await act(async () => row.click());
            expect(state.store.selectProject).toHaveBeenCalledWith('two', expect.anything());
            expect(state.openDraftId).toHaveBeenCalledWith('one');
        } finally {
            entries.splice(0, entries.length, ...original);
        }
    });
    const menuSections = () =>
        [...document.body.querySelectorAll<HTMLElement>('section')].map(section => [
            section.getAttribute('aria-label'),
            [...section.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(row => [
                row.textContent,
                row.querySelector('[role="img"]')?.getAttribute('aria-label'),
            ]),
        ]);

    it('lifts a question above the spaces with the name of its space and drops its idle parent', async () => {
        state.store.activity.total = 1;
        state.store.activity.attentionTotal = 1;
        const entries = state.store.activity.spaces[0].entries as ActivityEntry[];
        const original = entries.splice(
            0,
            entries.length,
            { id: 'parent', chatId: 'parent', title: 'Parent', kind: 'chat', context: true, depth: 0 },
            { id: 'child', chatId: 'child-chat', title: 'Question', kind: 'chat', attention: true, depth: 1 }
        );
        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
            expect(menuSections()).toEqual([
                ['Need your attention', [['QuestionClowdy', 'Waiting for you']]],
                ['Reforma', [['Layout', 'Working']]],
            ]);

            const question = document.querySelector<HTMLElement>('section [role="menuitem"]')!;
            await act(async () => question.click());
            expect(state.store.activity.open).toHaveBeenCalledWith('one', 'child-chat', undefined);
        } finally {
            entries.splice(0, entries.length, ...original);
        }
    });

    it('keeps the own status of a working or failed parent when its thread asks', async () => {
        state.store.activity.total = 1;
        state.store.activity.attentionTotal = 2;
        state.store.activity.runs.set('failed', { status: 'failed' });
        const entries = state.store.activity.spaces[0].entries as ActivityEntry[];
        const original = entries.splice(
            0,
            entries.length,
            { id: 'working', chatId: 'working', title: 'Busy', kind: 'chat', depth: 0 },
            { id: 'ask-one', chatId: 'ask-one', title: 'First', kind: 'chat', attention: true, depth: 1 },
            { id: 'failed', chatId: 'failed', title: 'Broken', kind: 'chat', unread: true, depth: 0 },
            { id: 'ask-two', chatId: 'ask-two', title: 'Second', kind: 'chat', attention: true, depth: 1 }
        );
        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
            expect(menuSections().slice(0, 2)).toEqual([
                [
                    'Need your attention',
                    [
                        ['FirstClowdy', 'Waiting for you'],
                        ['SecondClowdy', 'Waiting for you'],
                    ],
                ],
                [
                    'Clowdy',
                    [
                        ['Busy', 'Working'],
                        ['Broken', 'Failed'],
                    ],
                ],
            ]);
        } finally {
            entries.splice(0, entries.length, ...original);
        }
    });

    it('hides when no agents are active and appears again when work starts', async () => {
        state.store.activity.total = 0;
        await act(async () => root.render(<ActivityStatus />));
        expect(container.querySelector('button')).toBeNull();

        state.store.activity.total = 1;
        // The store of this test is a plain object, which nobody is told about.
        await act(async () => root.render(<ActivityStatus key="again" />));
        expect(container.querySelector('button[aria-label="Agent activity: 1 agent"]')).not.toBeNull();
    });

    it('puts the unread count before its label in the Russian summary', async () => {
        setLocale('ru');
        state.store.activity.total = 1;
        state.store.activity.unreadTotal = 2;
        state.store.activity.draftTotal = 1;

        await act(async () => root.render(<ActivityStatus />));

        expect(container.querySelector('button')?.textContent).toBe('1 агент, 2 непрочитано, 1 черновик');
    });

    it('groups active chats and subagents by Space and opens the selected agent', async () => {
        await act(async () => root.render(<ActivityStatus />));
        const badge = container.querySelector<HTMLButtonElement>('button[aria-label="Agent activity: 3 agents"]')!;
        expect([badge.dataset.tone, badge.dataset.shape]).toEqual(['success', 'pill']);
        expect(badge.querySelector('[data-live]')).not.toBeNull();

        await act(async () => badge.click());

        const sections = [...document.body.querySelectorAll<HTMLElement>('section')];
        expect(sections.map(section => section.getAttribute('aria-label'))).toEqual(['Clowdy', 'Reforma']);
        expect(sections[0].textContent).toContain('Spaces');
        expect(sections[0].textContent).toContain('Research');
        expect(sections[1].textContent).toContain('Layout');
        expect(sections[0].querySelector('[data-provider="codex"]')).not.toBeNull();

        const research = [...sections[0].querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Research')
        )!;
        const layout = [...sections[1].querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Layout')
        )!;
        expect(research.querySelector('svg')).not.toBeNull();
        expect(layout.querySelector('svg')).not.toBeNull();
        await act(async () => research.click());
        expect(state.store.activity.open).toHaveBeenCalledWith('one', 'chat-one', 'run-two');
    });

    it('keeps the menu open when an unread completion is dismissed without navigation', async () => {
        state.store.activity.total = 0;
        state.store.activity.unreadTotal = 1;
        const entries = state.store.activity.spaces[0].entries as ActivityEntry[];
        entries.push({
            id: 'done',
            chatId: 'chat-done',
            title: 'Finished',
            kind: 'chat',
            engine: 'codex',
            unread: true,
            finishedAt: 10,
        });
        await act(async () => root.render(<ActivityStatus />));
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        const action = document.querySelector<HTMLButtonElement>('button[aria-label="Mark Finished completion seen"]')!;
        await act(async () => {
            action.click();
            await new Promise(resolve => setTimeout(resolve, 0));
        });
        expect(state.store.activity.markSeen).toHaveBeenCalledWith('one', 'done', 10, undefined);
        expect(state.store.activity.open).not.toHaveBeenCalled();
        expect(document.querySelector('[role="menu"]')).not.toBeNull();
        entries.pop();
    });

    it('does not say Idle while activity is unavailable', async () => {
        state.store.activity.status = 'unavailable';
        state.store.activity.total = 0;
        await act(async () => root.render(<ActivityStatus />));

        expect(container.querySelector('button[aria-label="Agent activity: Activity unavailable"]')).not.toBeNull();
        expect(container.textContent).not.toContain('Idle');
    });

    it('opens the activity list from the keyboard', async () => {
        await act(async () => root.render(<ActivityStatus />));
        const badge = container.querySelector<HTMLButtonElement>('button[aria-label="Agent activity: 3 agents"]')!;

        await act(async () => {
            badge.focus();
            badge.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            badge.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });

        expect(document.body.querySelector('section[aria-label="Clowdy"]')).not.toBeNull();
        const first = document.querySelector<HTMLElement>('section[aria-label="Clowdy"] [role="menuitem"]')!;
        await act(async () => {
            first.focus();
            first.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            first.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowDown', bubbles: true }));
        });
        expect(document.activeElement?.textContent).toContain('Research');
    });

    it('lists all Spaces with entries in the activity menu', async () => {
        await act(async () => root.render(<ActivityStatus />));
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());

        const sections = [...document.body.querySelectorAll<HTMLElement>('section')];
        expect(sections.map(section => section.getAttribute('aria-label'))).toEqual(['Clowdy', 'Reforma']);
        expect(document.body.querySelectorAll('[role="menuitem"]')).toHaveLength(3);
    });

    it('shows the empty placeholder when counts are nonzero but no visible spaces have entries', async () => {
        const originalProjects = state.store.activityProjects;
        state.store.activityProjects = [];
        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());

            const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
            expect(items.map(item => item.textContent)).toEqual(['No activity']);
        } finally {
            state.store.activityProjects = originalProjects;
        }
    });

    it('shows the compact work-progress pill in active chat rows with a workPlan', async () => {
        state.store.activity.runs.set('a', {
            status: 'running',
            workPlan: {
                steps: [
                    { title: 'Read code', status: 'completed' },
                    { title: 'Edit component', activeTitle: 'Editing component', status: 'in_progress' },
                    { title: 'Run tests', status: 'pending' },
                ],
            },
        });
        state.store.activity.runs.set('c', {
            status: 'running',
            awaitingUser: true,
            workPlan: {
                steps: [{ title: 'Confirm', status: 'in_progress' }],
            },
        });

        await act(async () => root.render(<ActivityStatus />));
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());

        const rows = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        const spaces = rows.find(row => row.textContent?.includes('Spaces'))!;
        const layout = rows.find(row => row.textContent?.includes('Layout'))!;

        const spacesPill = spaces.querySelector('[data-work-progress]')!;
        expect(spacesPill.textContent).toBe('1/3');
        expect(spacesPill.firstElementChild?.textContent).toBe('1/3');
        expect(spacesPill.lastElementChild?.getAttribute('data-tone')).toBe('success');
        expect(spaces.querySelector('[data-live="true"]')).not.toBeNull();
        expect(spaces.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Editing component, 1 of 3 done');

        // A run waiting on user input hides the progress pill so the purple dot never reads as still running.
        expect(layout.querySelector('[data-work-progress]')).toBeNull();
        expect(layout.querySelector('[data-tone="accent"]')).not.toBeNull();
        expect(layout.querySelector('[data-live="true"]')).toBeNull();
        expect(layout.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('Waiting for you');

        // Focusing the pill opens the full step-list card with status chips.
        const trigger = spaces.querySelector<HTMLElement>('[role="img"]')!;
        await act(async () => trigger.focus());
        const tooltip = document.body.querySelector<HTMLElement>('[role="tooltip"]')!;
        expect(tooltip.textContent).toContain('Work progress');
        expect(tooltip.textContent).toContain('1 of 3 done');
        expect(tooltip.textContent).toContain('Read code');
        expect(tooltip.textContent).toContain('Done');
        expect(tooltip.textContent).toContain('Edit component');
        expect(tooltip.textContent).toContain('In progress');
        expect(tooltip.textContent).toContain('Run tests');
        expect(tooltip.textContent).toContain('Pending');
    });

    it('shows only a warning dot without a progress pill for an unread completed chat with a workPlan', async () => {
        const entries = state.store.activity.spaces[0].entries as ActivityEntry[];
        entries.push({
            id: 'done-plan',
            chatId: 'chat-done-plan',
            title: 'Finished plan',
            kind: 'chat',
            unread: true,
            finishedAt: 10,
        });
        state.store.activity.runs.set('done-plan', {
            status: 'succeeded',
            workPlan: {
                steps: [
                    { title: 'Step 1', status: 'completed' },
                    { title: 'Step 2', status: 'completed' },
                ],
            },
        });
        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());

            const rows = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
            const doneRow = rows.find(row => row.textContent?.includes('Finished plan'))!;
            expect(doneRow.querySelector('[data-work-progress]')).toBeNull();
            expect(doneRow.querySelector('[data-tone="warning"]')).not.toBeNull();
        } finally {
            entries.pop();
        }
    });

    it('keeps the work-progress pill with a hollow green ring when agents work inside an idle parent chat', async () => {
        const entries = state.store.activity.spaces[0].entries as ActivityEntry[];
        const original = entries.splice(
            0,
            entries.length,
            { id: 'parent', chatId: 'parent', title: 'Parent', kind: 'chat', context: true, workingInside: true },
            { id: 'child', chatId: 'child-chat', title: 'Child', kind: 'chat', depth: 1 }
        );
        state.store.activity.runs.set('parent', {
            status: 'succeeded',
            workPlan: {
                steps: [
                    { title: 'Plan', status: 'completed' },
                    { title: 'Delegate', activeTitle: 'Waiting for threads', status: 'in_progress' },
                ],
            },
        });
        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());

            const rows = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
            const parentRow = rows.find(row => row.textContent?.includes('Parent'))!;
            const pill = parentRow.querySelector('[data-work-progress]')!;
            expect(pill.textContent).toBe('1/2');
            expect(pill.getAttribute('data-ring')).toBe('true');
            expect(pill.querySelector('[data-live="true"]')).toBeNull();
            expect(parentRow.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
                'Agents work inside, 1 of 2 done'
            );
        } finally {
            entries.splice(0, entries.length, ...original);
        }
    });

    it('opens the work-progress card on touch tap in the activity menu without opening the chat when tapping inside the card', async () => {
        const originalMatchMedia = window.matchMedia.bind(window);
        const mediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation(query =>
            query === '(hover: none), (pointer: coarse)'
                ? ({
                      matches: true,
                      media: query,
                      onchange: null,
                      addEventListener() {},
                      removeEventListener() {},
                      addListener() {},
                      removeListener() {},
                      dispatchEvent: () => false,
                  } as MediaQueryList)
                : originalMatchMedia(query)
        );
        state.store.activity.runs.set('a', {
            status: 'running',
            workPlan: {
                steps: [
                    { title: 'Read code', status: 'completed' },
                    { title: 'Edit component', activeTitle: 'Editing component', status: 'in_progress' },
                ],
            },
        });
        const touch = {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            width: 20,
            height: 20,
            pressure: 0.5,
        };
        const tap = async (target: HTMLElement) =>
            act(async () => {
                target.dispatchEvent(new PointerEvent('pointerdown', touch));
                target.dispatchEvent(new PointerEvent('pointerup', touch));
                target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
            });

        try {
            await act(async () => root.render(<ActivityStatus />));
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());

            const spaces = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row =>
                row.textContent?.includes('Spaces')
            )!;
            const trigger = spaces.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
            expect(trigger).not.toBeNull();

            await tap(trigger);
            const dialog = () =>
                document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Work progress"]');
            expect(dialog()).not.toBeNull();
            expect(state.store.activity.open).not.toHaveBeenCalled();

            // Tapping a step inside the card must not bubble to the menu item and open the chat.
            const step = dialog()!.querySelector<HTMLElement>('li')!;
            await tap(step);
            expect(state.store.activity.open).not.toHaveBeenCalled();
            expect(dialog()).not.toBeNull();
            expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
        } finally {
            mediaSpy.mockRestore();
        }
    });
});
