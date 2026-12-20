// @vitest-environment happy-dom
import { docToPlainText } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { SERVERS_POLL_MS, serversOf } from '../servers/serversStore';
import { TerminalCommandsContent } from './TerminalCommands';

import type { FixtureServersOptions } from '../../daemon/fixtureServers';
import type { Place } from '../sidePanel/currentPlace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Opening a file in the Files tab loads the file manager and its editor, which is not what these tests are about.
vi.mock('../files/openInFiles', () => ({ openInFiles: vi.fn().mockResolvedValue(true) }));

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let transport: FixtureTransport;
let place: Place;

// The babel plugin that makes the app's components observers does not run under Vitest.
const Content = TerminalCommandsContent;

async function setup(servers: FixtureServersOptions = { startDelayMs: 500 }) {
    transport = new FixtureTransport({ data: createFixtureData(), servers });
    root = new RootStore(transport);
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
    place = { folder: root.selectedProject!.project.folders[0] };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const draw = async (close = vi.fn()) => {
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={root}>
                <Content place={place} close={close} />
            </RootStoreProvider>
        );
    });
    await advance(0);

    return close;
};
const press = (target: Element | null | undefined) => act(async () => (target as HTMLElement).click());
const rows = () => [...container.querySelectorAll<HTMLElement>('[data-server-row]')];
const rowOf = (name: string) => rows().find(row => row.textContent?.startsWith(name));
const control = (name: string, action: string) =>
    rowOf(name)?.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);

beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(openInFiles).mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    serversOf(transport).dispose();
    root.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the commands of the Terminal tab', () => {
    it('lists the commands of the place, with a port or without, and no link, each with the small controls of its state', async () => {
        await setup({ states: ['running', 'finished'], links: true });
        await draw();

        expect(rows().map(row => row.textContent?.split('localhost')[0])).toEqual(['buzz-api', 'buzz-web']);
        expect(
            [...container.querySelectorAll<HTMLElement>('[data-action]')].map(
                button => `${button.dataset.size}:${button.dataset.action}`
            )
        ).toEqual(['xs:output', 'xs:stop', 'xs:output', 'xs:start']);
        expect(container.textContent).not.toContain('Jira board');
        // The compact rows keep the dot of a port and leave its address to the card of the row.
        expect(container.textContent).not.toContain('localhost');
    });

    it('starts a command, closes, and shows its terminal at once in the tab', async () => {
        await setup();
        const close = await draw();

        await press(control('buzz-api', 'start'));
        await advance(0);

        expect(close).toHaveBeenCalledOnce();
        expect(root.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('terminal');
    });

    it('stops a running command without closing', async () => {
        await setup({ states: ['running', 'stopped'] });
        const close = await draw();

        await press(control('buzz-api', 'stop'));
        await advance(SERVERS_POLL_MS);

        expect(close).not.toHaveBeenCalled();
        expect(control('buzz-api', 'start')).not.toBeNull();
    });

    it('opens the shared Edit menu from Edit commands and links and opens the launch file manually', async () => {
        await setup({ none: true });
        await draw();

        expect(rows()).toHaveLength(0);
        expect(container.textContent).toBe('Edit commands and links');

        await press(container.querySelector('[role="row"]'));
        await advance(0);

        const openFileItem = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes(m.desktop_workspace_commands_open_file())
        );
        expect(openFileItem).toBeDefined();
        await press(openFileItem);

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.clowdy/launch.json']);
    });

    it('opens a separate New chat draft when asking the agent from Terminal commands', async () => {
        await setup({ none: true });
        const close = await draw();

        await press(container.querySelector('[role="row"]'));
        await advance(20);

        const firstItem = container.querySelector<HTMLElement>('[role="menuitem"]');
        expect(firstItem?.dataset.focused).toBe('true');

        const addLinkItem = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes(m.desktop_workspace_commands_add_link())
        );
        await press(addLinkItem);

        expect(close).toHaveBeenCalledOnce();
        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        expect(ui.draft).toBe(true);
        expect(docToPlainText(ui.newChatDrafts.get(ui.draftId!)!.doc)).toBe('Add a link to .clowdy/launch.json: ');
    });

    it('falls back to the folder checkout when asking the agent for an unready worktree', async () => {
        await setup({ none: true });
        place = {
            folder: place.folder,
            workspace: {
                id: 'wks_unready',
                folderId: place.folder.id,
                path: '/Users/dev/Clowdy/workspaces/car-rental/pending/car-rental',
                managed: true,
                ready: false,
            },
        };
        await draw();

        await press(container.querySelector('[role="row"]'));
        await advance(0);

        const detectItem = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes(m.desktop_workspace_commands_detect())
        );
        await press(detectItem);

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        expect(ui.draft).toBe(true);
        expect(ui.draftWorkspace).toBeNull();
        expect(ui.draftWorkspaceRow).toBeNull();
    });
});
