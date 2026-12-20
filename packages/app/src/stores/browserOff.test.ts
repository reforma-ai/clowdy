// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { panelOrder } from '../features/sidePanel/panelOrder';
import { shellCommands } from '../shell/shellCommands';
import { RootStore } from './RootStore';
import { initialUiFromSearch } from './UiStore';

import type { Transport } from '../daemon/transport';

const memory = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        data,
    };
};

let root: RootStore;
const stores: RootStore[] = [];

async function start(storage = memory(), options: { initialUi?: ReturnType<typeof initialUiFromSearch> } = {}) {
    root = new RootStore(new FixtureTransport(), { storage, ...options });
    stores.push(root);
    await root.load();

    return root;
}

const ui = () => root.ui.forProject(root.selectedProjectId!);
const commandIds = () => shellCommands(root as never).map(command => command.id);

beforeEach(() => panelOrder.reset());
afterEach(() => {
    for (const store of stores.splice(0)) store.dispose();
    panelOrder.setHidden([]);
    panelOrder.reset();
});

describe('the Browser tab while the built-in browser is turned off', () => {
    it('is there until the setting is off, and the setting is read when the window starts', async () => {
        await start();

        expect(root.browserSettings.status).toBe('ready');
        expect(root.browserSettings.enabled).toBe(true);
        expect(panelOrder.order).toContain('browser');
        expect(commandIds()).toContain('sidePanel.tab.browser');
    });

    it('goes from the order of the tabs, the commands and their keys, and the other tabs take its digit', async () => {
        await start();
        const before = shellCommands(root as never).filter(command => command.id.startsWith('sidePanel.tab.'));

        expect(before.map(command => command.id)).toContain('sidePanel.tab.browser');
        expect(await root.browserSettings.setEnabled(false)).toBe(true);
        expect(panelOrder.order).toEqual(['info', 'files', 'changes', 'docs', 'terminal', 'tasks']);

        const after = shellCommands(root as never).filter(command => command.id.startsWith('sidePanel.tab.'));

        expect(after.map(command => command.id)).not.toContain('sidePanel.tab.browser');
        expect(after.map(command => command.keys)).toEqual([
            '$mod+0',
            '$mod+1',
            '$mod+2',
            '$mod+3',
            '$mod+4',
            '$mod+5',
        ]);
    });

    it('comes back at its place when the setting is turned on again, also after the order was changed while it was away', async () => {
        const storage = memory();

        await start(storage);
        panelOrder.setOrder(['info', 'browser', 'files', 'changes', 'docs', 'terminal', 'tasks']);
        await root.browserSettings.setEnabled(false);
        expect(panelOrder.order).toEqual(['info', 'files', 'changes', 'docs', 'terminal', 'tasks']);
        // Dragging the tabs that are left keeps the hidden one after the tab it followed.
        panelOrder.setOrder(['info', 'tasks', 'files', 'changes', 'docs', 'terminal']);
        await root.browserSettings.setEnabled(true);
        expect(panelOrder.order).toEqual(['info', 'browser', 'tasks', 'files', 'changes', 'docs', 'terminal']);
    });

    it('is not a tab a project can be left on: a project that was, and a page address that names it, show Info', async () => {
        const storage = memory();

        await start(storage);
        ui().openSidePanelTab('browser');
        expect(ui().sidePanelTab).toBe('browser');
        await root.browserSettings.setEnabled(false);
        expect(ui().sidePanelTab).toBe('info');
        expect(ui().sidePanelOpen).toBe(true);
        // The choice is the project's own and comes back with the browser.
        await root.browserSettings.setEnabled(true);
        expect(ui().sidePanelTab).toBe('browser');

        root.dispose();
        storage.setItem('clowdy:browser:enabled', 'false');
        await start(storage, { initialUi: initialUiFromSearch('?panelTab=browser&panel=open') });
        expect(root.browserSettings.enabled).toBe(true);
        await root.browserSettings.setEnabled(false);
        expect(ui().sidePanelTab).toBe('info');
    });

    it('cannot be opened, toggled or shown by an action, which gives Info for a remembered tab and nothing for the rest', async () => {
        await start();
        await root.browserSettings.setEnabled(false);
        const project = ui();

        project.showSidePanelTab('terminal');
        project.openSidePanelTab('browser');
        expect(project.sidePanelTab).toBe('terminal');
        expect(project.sidePanelOpen).toBe(false);
        project.toggleSidePanelTab('browser');
        expect(project.sidePanelTab).toBe('terminal');
        expect(project.sidePanelOpen).toBe(false);
        project.showSidePanelTab('browser');
        expect(project.sidePanelTab).toBe('info');
    });

    it('does not show for a moment at the next start: the last answer is kept until the daemon answers', async () => {
        const storage = memory();

        await start(storage);
        await root.browserSettings.setEnabled(false);

        const never = new FixtureTransport();
        never.getBrowserSettings = () => new Promise(() => undefined);
        const next = new RootStore(never as Transport, { storage });
        stores.push(next);
        root = next;

        expect(next.browserSettings.enabled).toBe(false);
        expect(next.browserSettings.ready).toBe(false);
        expect(panelOrder.order).not.toContain('browser');
        // With no answer kept, the window behaves as before the switch.
        const fresh = new RootStore(never as Transport, { storage: memory() });
        stores.push(fresh);
        expect(fresh.browserSettings.enabled).toBe(true);
        expect(panelOrder.order).toContain('browser');
    });
});
