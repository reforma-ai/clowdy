// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { filesStoreOf } from '../files/useFilesStore';
import { openQuickSearch } from './openQuickSearch';
import { TYPING_DELAY } from './QuickSearchModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let store: RootStore;

const memoryStorage = () => {
    const data: Record<string, string> = {};

    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => void (data[key] = value),
    };
};

/** The window draws on the next animation frame and its content mounts a little later; a search waits out the pause of typing and a round trip. */
async function settle(ms = 60) {
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, ms));
    });
}

const field = () => document.body.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const rows = () => [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
/** A row's text without the time a chat's row ends with, which has a test of its own. */
const textOf = (row: Element) => {
    const copy = row.cloneNode(true) as Element;

    copy.querySelector('[title^="Last active"]')?.remove();

    return copy.textContent;
};
const names = () => rows().map(textOf);
const note = () => document.body.querySelector('[role="status"], [role="alert"]')?.textContent;
const tabs = () =>
    [...document.body.querySelectorAll<HTMLElement>('[role="radio"], [role="tab"], button[aria-pressed]')].filter(
        button => ['All', 'Files', 'Text'].includes(button.textContent ?? '')
    );
const selected = () => rows().find(row => row.hasAttribute('data-active'));

function type(value: string) {
    act(() => {
        field().focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
        field().dispatchEvent(new Event('input', { bubbles: true }));
    });
}

const press = (key: string, init: KeyboardEventInit = {}) =>
    act(() => {
        field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    });

async function search(value: string) {
    type(value);
    await settle(TYPING_DELAY + 100);
}

async function open(tab: Parameters<typeof openQuickSearch>[1]) {
    act(() => openQuickSearch(store, tab));
    await settle();
}

const manager = (kind: 'files' | 'docs' = 'files') => {
    const project = store.selectedProject!;

    return filesStoreOf(store).managerOf(project.project.id, { folder: project.project.folders[0]! }, kind);
};

beforeEach(async () => {
    // The modal animates by itself, whatever the motion setting; a test that ends while it moves leaves a cancelled animation behind.
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));

    store = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
    await store.load();
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);

    vi.restoreAllMocks();
    store.dispose();
    document.body.innerHTML = '';
});

describe('the quick search palette', () => {
    it('opens on the tab it was asked for, with the field focused and a hint for it', async () => {
        await open('files');

        expect(document.activeElement).toBe(field());
        expect(field().placeholder).toBe('Search files by name');
        expect(note()).toBe('Type the name of a file, or a part of its path');
        expect(
            tabs().find(
                tab =>
                    tab.getAttribute('aria-pressed') === 'true' ||
                    tab.getAttribute('aria-checked') === 'true' ||
                    tab.getAttribute('aria-selected') === 'true'
            )?.textContent
        ).toBe('Files');
    });

    it('lists the files whose names have what was typed, the best first, and marks the part that matched', async () => {
        await open('files');
        await search('price');

        expect(names()).toEqual(['price.tssrc/booking', 'price.test.tssrc/booking']);
        expect(rows()[0]!.querySelector('mark')?.textContent).toBe('price');
        expect(selected()).toBe(rows()[0]);
    });

    it('finds the lines of files that have the words, with where they are, and tells when there is nothing', async () => {
        await open('text');
        await search('weekend');

        expect(rows().map(row => row.textContent)).toEqual(
            expect.arrayContaining([expect.stringContaining('price.ts:1')])
        );
        expect(rows().every(row => row.querySelector('mark'))).toBe(true);

        await search('no such words in any file');

        expect(rows()).toEqual([]);
        expect(note()).toBe('No matches');
    });

    it('shows tasks alongside other results in the All tab', async () => {
        await open('all');
        await search('booking');

        const headings = [...document.body.querySelectorAll('[role="listbox"] [role="group"]')].map(group =>
            group.getAttribute('aria-label')
        );

        expect(headings).toEqual(['Tasks', 'Chats', 'Docs', 'Files', 'Text']);
    });

    it('opens the exact completed task ahead of newer tasks that mention its key', async () => {
        await act(async () => {
            await store.command({
                type: 'task.create',
                projectId: FIXTURE_PROJECT_ID,
                title: 'Follow-up to CAR-22',
            });
        });
        await open('all');
        await search('car-22');

        expect(names()).toContainEqual(expect.stringContaining('Follow-up to CAR-22'));
        expect(selected()?.textContent).toContain('CAR-22');
        press('Enter');

        expect(store.selectedProjectUi?.taskId).toBe('t-22');
        expect(store.selectedProjectUi?.sidePanelTab).toBe('tasks');
    });

    it('finds a task by words mentioned only in its description', async () => {
        await open('all');
        await search('spans a month end');

        expect(names()).toContain('Weekend pricing rulesCAR-23');
    });

    it('lists the latest chats of the project before anything is typed, and finds the ones whose title has the words', async () => {
        await open('chats');

        const latest = [...store.selectedProject!.chats.values()]
            .filter(chat => chat.archivedAt === undefined && chat.parentChatId === undefined)
            .toSorted((a, b) => b.updatedAt - a.updatedAt)
            .map(chat => chat.title);

        expect(names()).toEqual(latest);
        expect(field().placeholder).toBe('Search chats by title');

        await search('architecture');

        expect(names()).toEqual(['Architecture questions']);
        expect(rows()[0]!.querySelector('mark')?.textContent).toBe('Architecture');

        await search('no chat has these words');

        expect(rows()).toEqual([]);
        expect(note()).toBe('No chats found');
    });

    it('lists an archived chat that answers under its own heading, after the chats in use, with no note on its row', async () => {
        const project = store.selectedProject!;
        const archived = [...project.chats.values()].find(chat => chat.title === 'First version')!;

        act(
            () =>
                void project.chats.set(archived.id, {
                    ...archived,
                    title: 'Booking first version',
                    archivedAt: Date.now(),
                })
        );
        await open('chats');
        await search('booking');

        const groups = [...document.body.querySelectorAll('[role="listbox"] [role="group"]')];

        expect(groups.map(group => group.getAttribute('aria-label'))).toEqual(['Chats', 'Archived chats']);
        expect([...groups[1]!.querySelectorAll('[role="option"]')].map(textOf)).toEqual(['Booking first version']);
    });

    it('says on every chat row when the chat was last active, with the exact time on hover, so chats of one title are told apart', async () => {
        const project = store.selectedProject!;
        const [recent, old, older] = [...project.chats.values()].filter(chat => chat.parentChatId === undefined);
        const now = Date.now();
        const years = new Date(now).getFullYear() - 5;
        const fiveYearsAgo = new Date(years, 2, 15, 9, 30).getTime();

        act(() => {
            project.chats.set(recent!.id, {
                ...recent!,
                title: 'Booking now',
                updatedAt: now - 30 * 60_000,
                archivedAt: now,
            });
            project.chats.set(old!.id, { ...old!, title: 'Booking old', updatedAt: fiveYearsAgo, archivedAt: now });
            project.chats.set(older!.id, { ...older!, title: 'Booking mid', updatedAt: now - 3 * 3_600_000 });
        });
        await open('chats');
        await search('booking');

        const time = (title: string) => {
            const row = rows().find(candidate => textOf(candidate) === title)!;

            return row.querySelector<HTMLElement>('[title^="Last active"]')!;
        };

        expect(time('Booking mid').textContent).toBe('3h ago');
        expect(time('Booking now').textContent).toBe('30m ago');
        expect(time('Booking old').textContent).toBe(`Mar 15, ${years}`);
        expect(time('Booking old').title).toBe(`Last active Mar 15, ${years} 9:30 AM`);
    });

    it('shows commands and links before recent chats on the All tab while nothing is typed, and nothing of the files', async () => {
        await open('all');

        expect(names().length).toBeGreaterThan(0);
        expect(
            [...document.body.querySelectorAll('[role="listbox"] [role="group"]')].map(group =>
                group.getAttribute('aria-label')
            )
        ).toEqual(['Commands and links', 'Recent chats']);
    });

    it('opens the chat of the row on Enter, and leaves the side panel as it was', async () => {
        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        const target = [...store.selectedProject!.chats.values()].find(
            chat => chat.title === 'Architecture questions'
        )!;

        await open('chats');
        await search('architecture');
        press('Enter');
        await settle(200);

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
        expect(ui.chatId).toBe(target.id);
        expect(ui.sidePanelOpen).toBe(false);
    });

    it("moves the row with the arrows, and opens the file of the row on Enter in the side panel's Files tab, which it shows", async () => {
        await open('files');
        await search('price');
        press('ArrowDown');

        expect(selected()).toBe(rows()[1]);
        expect(field().getAttribute('aria-activedescendant')).toBe(rows()[1]!.id);

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);

        expect(ui.sidePanelOpen).toBe(false);

        press('Enter');
        await settle(200);

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('files');
        expect(manager().tabs.active?.path).toBe('src/booking/price.test.ts');
    });

    it('opens a line with its match selected and restores the query and results on reopening', async () => {
        await open('text');
        await search('weekendRate');
        const matches = names();
        press('Enter');
        await settle(200);

        const active = manager().tabs.active;

        expect(active?.path).toBe('src/booking/price.ts');
        expect(manager().tabs.active?.state?.selection.main.empty).toBe(false);

        await open('text');

        expect(field().value).toBe('weekendRate');
        expect(matches.length).toBeGreaterThan(0);
        expect(names()).toEqual(matches);
    });

    it('browses past searches at the field boundaries and restores unfinished text', async () => {
        await open('files');
        await search('schema');
        await search('price');

        field().setSelectionRange(2, 2);
        press('ArrowUp');
        expect(field().value).toBe('price');
        expect(selected()).toBe(rows()[1]);

        type('unfinished');
        field().setSelectionRange(0, 0);
        press('ArrowUp');
        expect(field().value).toBe('price');
        press('ArrowUp');
        expect(field().value).toBe('schema');
        press('ArrowDown');
        expect(field().value).toBe('price');
        press('ArrowDown');
        expect(field().value).toBe('unfinished');
        expect(field().selectionStart).toBe('unfinished'.length);
        expect(field().selectionEnd).toBe('unfinished'.length);

        type('schema');
        field().setSelectionRange(0, 0);
        press('ArrowUp');
        expect(field().value).toBe('price');
        press('ArrowDown');
        expect(field().value).toBe('schema');
    });

    it('keeps separate search history for a folder and its worktree', async () => {
        const { id: folderId, path } = store.selectedProject!.project.folders[0]!;
        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        const worktree = {
            id: 'wks_search_history',
            folderId,
            path: `${path}-worktree`,
            branch: 'worktree',
            managed: true,
            ready: true,
        };
        act(() => ui.openDraft([], folderId));
        await open('chats');
        type('booking');
        press('Escape');
        await settle();

        act(() => {
            ui.openDraft([], folderId, { mode: 'existing', path: worktree.path });
            ui.setDraftWorkspaceRow(worktree);
        });
        await open('chats');
        press('ArrowUp');
        expect(field().value).toBe('');
        type('architecture');
        press('Escape');
        await settle();

        act(() => ui.openDraft([], folderId));
        await open('chats');
        expect(field().value).toBe('booking');
        type('');
        press('ArrowUp');
        expect(field().value).toBe('booking');
    });

    it('opens a row that is pressed', async () => {
        await open('files');
        await search('schema');

        await act(async () => rows()[0]!.click());
        await settle(200);

        expect(manager().tabs.active?.path).toBe('src/db/schema.ts');
    });

    it('changes the tab with Tab and Shift+Tab, keeping the focus in the field, and goes to the tab it is asked for when it is open already', async () => {
        await open('all');
        await search('price');
        press('Tab');
        await settle();

        expect(field().placeholder).toBe('Search commands and links');

        press('Tab');
        await settle();

        expect(field().placeholder).toBe('Search chats by title');

        press('Tab');
        await settle();

        expect(field().placeholder).toBe('Search documents by name');

        press('Tab');
        await settle();

        expect(field().placeholder).toBe('Search files by name');
        expect(document.activeElement).toBe(field());
        expect(document.body.querySelectorAll('[role="listbox"] [role="group"]')).toHaveLength(1);

        press('Tab', { shiftKey: true });
        press('Tab', { shiftKey: true });
        press('Tab', { shiftKey: true });
        press('Tab', { shiftKey: true });
        press('Tab', { shiftKey: true });
        await settle();

        expect(field().placeholder).toBe('Search the text in files');

        await open('files');

        expect(field().placeholder).toBe('Search files by name');
        expect(document.body.querySelectorAll('input[role="combobox"]')).toHaveLength(1);
    });

    it('finds the documents below .clowdy/docs, which the file names leave out, and opens one in the Docs tab', async () => {
        await open('files');
        await search('pricing');

        expect(rows()).toEqual([]);

        await open('docs');

        expect(field().placeholder).toBe('Search documents by name');

        await search('pricing');

        // The name that starts with the word first, then the files of a folder that has it, the shorter name first: each with the folder it is in, from the folder of the project.
        expect(names()).toEqual([
            'pricing.md.clowdy/docs/decisions',
            'plan.md.briefback/weekend-pricing',
            'handoff.md.briefback/weekend-pricing',
            'competitors.md.briefback/weekend-pricing/research',
        ]);
        expect(rows()[0]!.querySelector('mark')?.textContent).toBe('pricing');

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);

        press('Enter');
        await settle(200);

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('docs');
        expect(manager('docs').tabs.active?.path).toBe('.clowdy/docs/decisions/pricing.md');
        expect(manager().tabs.documents.map(document => document.path)).not.toContain(
            '.clowdy/docs/decisions/pricing.md'
        );
    });

    it('finds the files of .briefback by their path, in the sources in the order of the registry, and nothing of a source the folder does not have', async () => {
        await open('docs');
        await search('briefback plan');

        expect(names()).toEqual(['plan.md.briefback/weekend-pricing']);

        await search('openspec');

        expect(rows()).toEqual([]);
        expect(note()).toBe('No documents found');
    });

    it('finds a plan of .briefback by its path, typed nearly as written, on the Docs tab and on the All tab before the files, and opens it in the Docs tab', async () => {
        await open('docs');
        await search('weekend-pricing/plan');

        expect(names()).toEqual(['plan.md.briefback/weekend-pricing']);

        await open('all');
        await search('plan');

        const groups = [...document.body.querySelectorAll('[role="listbox"] [role="group"]')].map(group =>
            group.getAttribute('aria-label')
        );

        expect(groups.indexOf('Docs')).toBeGreaterThanOrEqual(0);
        expect(groups.indexOf('Docs')).toBeLessThan(groups.includes('Files') ? groups.indexOf('Files') : Infinity);

        await open('docs');
        await search('weekend-pricing/plan');
        press('Enter');
        await settle(200);

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);

        expect(ui.sidePanelTab).toBe('docs');
        expect(manager('docs').tabs.active?.path).toBe('.briefback/weekend-pricing/plan.md');
    });

    it("finds a file the tree shows although the project's list of files leaves it out, as it does one that git ignores", async () => {
        // The fixture's list has no tsconfig.json, its folder has.
        await open('files');
        await search('tsconfig');

        expect(names()).toEqual(['tsconfig.json']);
    });

    it('does not show the hidden files until the tree does, and not the ones of another folder', async () => {
        await open('files');
        await search('gitignore');

        expect(rows()).toEqual([]);
        expect(note()).toBe('No files found');
    });

    it('closes with Escape, and opens again afterwards', async () => {
        await open('files');
        act(() => void field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        await settle();

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();

        await open('text');

        expect(field().placeholder).toBe('Search the text in files');
    });

    it('does not open over another dialog, which the keys would otherwise reach', async () => {
        act(() => void Modal.create({ id: 'other', component: <p>Another dialog</p> }));
        await settle();
        await open('files');

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
        expect(document.body.textContent).toContain('Another dialog');
    });

    it('is not opened where there is no project', async () => {
        store.selectedProjectId = null;
        await open('all');

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
    });

    it('lists and filters commands and links on the Commands tab, and runs or opens them on Enter', async () => {
        const transport = new FixtureTransport({
            servers: { states: ['running', 'stopped'], commands: true, links: true, startDelayMs: 10 },
        });
        store.dispose();
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        await store.browserSettings.setEnabled(false);
        const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

        await open('commands');

        expect(rows().map(row => row.textContent)).toEqual([
            expect.stringContaining('buzz-api'),
            expect.stringContaining('buzz-web'),
            expect.stringContaining('bun-install'),
            expect.stringContaining('Jira board'),
            expect.stringContaining('Storybook'),
        ]);

        // Running server opens on Enter.
        press('Enter');
        await settle(100);

        expect(openSpy).toHaveBeenCalledWith('http://localhost:3000', '_blank', 'noopener');
        expect(document.body.querySelector('[role="combobox"]')).toBeNull();

        // Stopped command starts on Enter and closes the palette.
        await open('commands');
        type('bun-install');
        await settle();
        expect(rows()).toHaveLength(1);
        press('Enter');
        await settle(100);

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
        const listed = await transport.listServers(FIXTURE_PROJECT_ID, {
            folderId: store.selectedProject!.project.folders[0]!.id,
        });
        expect(listed.servers.find(server => server.name === 'bun-install')?.status).toBe('running');
    });

    it('shows Stop for a running command without a Show output button, and opens command output when clicking the row', async () => {
        const transport = new FixtureTransport({
            servers: { states: ['running', 'stopped'], commands: true },
        });
        store.dispose();
        store = new RootStore(transport, { storage: memoryStorage() });
        await store.load();
        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);

        await open('commands');
        const apiRow = rows()[0]!;
        const stopButton = apiRow.querySelector<HTMLButtonElement>('button[data-action="stop"]');

        expect(stopButton).not.toBeNull();
        expect(apiRow.querySelector('button[data-action="output"]')).toBeNull();

        // Stop keeps the palette open and updates the row status.
        await act(async () => stopButton!.click());
        await settle(100);

        expect(document.body.querySelector('[role="combobox"]')).not.toBeNull();
        expect(rows()[0]!.querySelector('button[data-action="stop"]')).toBeNull();

        const listed = await transport.listServers(FIXTURE_PROJECT_ID, {
            folderId: store.selectedProject!.project.folders[0]!.id,
        });
        expect(listed.servers[0]!.status).toBe('stopped');

        // Start a command without a URL and open its output by clicking its row.
        type('bun-install');
        await settle();
        press('Enter');
        await settle(100);

        await open('commands');
        type('bun-install');
        await settle();
        const commandRow = rows()[0]!;
        expect(commandRow.querySelector('button[data-action="stop"]')).not.toBeNull();
        expect(commandRow.querySelector('button[data-action="output"]')).toBeNull();

        await act(async () => commandRow.click());
        await settle(100);

        expect(document.body.querySelector('[role="combobox"]')).toBeNull();
        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('terminal');
    });
});
