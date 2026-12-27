// @vitest-environment happy-dom
import { docToPlainText } from '@clowdy/components/RichInput';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { SERVER_CAPTIONS, SERVER_CHANGED_NOTE, SERVER_CONTROL_GLYPH } from '../servers/serverRows';
import { SERVERS_EXTERNAL_NOTE, SERVERS_POLL_MS, SERVERS_STALE_NOTE, serversOf } from '../servers/serversStore';
import { BrowserServersCard } from './BrowserServers';
import { browserPreference } from './browserPreference';
import { siteIcons } from './siteIcons';

import type { FixtureServersOptions } from '../../daemon/fixtureServers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Opening a file in the Files tab loads the file manager and its editor, which is not what these tests are about.
vi.mock('../files/openInFiles', () => ({ openInFiles: vi.fn().mockResolvedValue(true) }));

// The babel plugin that makes the app's components observers does not run under Vitest.
const Card = observer(BrowserServersCard);

const FOLDER = { folderId: 'fld_car_rental' };

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let transport: FixtureTransport;
let command: ReturnType<typeof vi.fn>;

async function setup(servers: FixtureServersOptions = { startDelayMs: 500 }) {
    transport = new FixtureTransport({ data: createFixtureData(), servers });
    root = new RootStore(transport);
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
}

const render = (content: React.ReactNode) =>
    act(async () => {
        reactRoot.render(<RootStoreProvider value={root}>{content}</RootStoreProvider>);
    });
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const press = (element: Element | null | undefined) => act(async () => (element as HTMLElement).click());

/** The row of a server, or of a launch file that could not be read, in the card. */
const rowOf = (name: string) =>
    [...container.querySelectorAll('[role="row"]')].find(row => row.textContent?.includes(name));
/** The buttons a row offers, by what they do, in the order they are drawn. */
const controls = (name: string) =>
    [...(rowOf(name)?.querySelectorAll<HTMLButtonElement>('[data-action]') ?? [])].map(button => ({
        action: button.dataset.action,
        disabled: button.disabled,
    }));
const control = (name: string, action: string) =>
    rowOf(name)?.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);

const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes(label));

beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(openInFiles).mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    command = vi.fn().mockResolvedValue({ tabs: [], selectedId: null });
    Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: { command } } });
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    serversOf(transport).dispose();
    root.dispose();
    delete (window as { desktop?: unknown }).desktop;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the empty tab card', () => {
    it('gives each server the controls of its state, under a hint that says what the tab is for', async () => {
        await setup({ states: ['running', 'failed'] });
        await render(<Card />);
        await advance(0);

        // Show output comes first for every server that has a terminal; no Open button, the row itself opens a server that answers.
        expect(controls('buzz-api')).toEqual([
            { action: 'output', disabled: false },
            { action: 'stop', disabled: false },
        ]);
        expect(controls('buzz-web')).toEqual([
            { action: 'output', disabled: false },
            { action: 'start', disabled: false },
        ]);
        // Every control is a 30px button, and each address is written with its host after a dot.
        expect(
            [...container.querySelectorAll<HTMLElement>('[data-action]')].every(button => button.dataset.size === 'sm')
        ).toBe(true);
        expect(rowOf('buzz-api')?.textContent).toContain('localhost:3000');
        expect(rowOf('buzz-api')?.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('success');
        expect(rowOf('buzz-web')?.querySelector('[data-tone]')?.getAttribute('data-tone')).toBe('danger');
        // The hint comes first, with nothing about files in it and nothing under the list.
        expect(container.textContent?.startsWith('Run a server to preview your app, or enter a URL')).toBe(true);
        expect(container.textContent).not.toContain('launch.json');
        expect(
            container.querySelector('section > div')?.lastElementChild?.querySelector('[role="row"]')
        ).not.toBeNull();
    });

    it('opens a server that answers by a press on its row, with no Open button of its own', async () => {
        await setup({ states: ['running', 'external'] });
        await render(<Card />);
        await advance(0);

        // A server held by another program has nothing to show or stop, so its row has no button at all.
        expect(controls('buzz-web')).toEqual([]);

        await press(rowOf('buzz-api'));

        expect(command).toHaveBeenCalledWith({ type: 'navigate', url: 'http://localhost:3000' });

        await press(rowOf('buzz-web'));

        expect(command).toHaveBeenCalledWith({ type: 'navigate', url: 'http://localhost:5280' });
    });

    it('opens the worktree server in the device preview without navigating the native browser', async () => {
        await setup({ none: true });
        const data = withFixtureWorkspace(createFixtureData());
        const peer = new FixtureTransport({ data, servers: { states: ['running', 'stopped'], links: true } });
        const peerList = vi.spyOn(peer, 'listServers');
        const desktopList = vi.spyOn(transport, 'listServers');
        const open = vi.fn();
        const folder = root.selectedProject!.project.folders[0]!;
        const workspace = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        try {
            await render(
                <PlaceTransportProvider value={peer}>
                    <Card preview={{ projectId: FIXTURE_PROJECT_ID, place: { folder, workspace }, open }} />
                </PlaceTransportProvider>
            );
            await advance(0);

            await press(rowOf('buzz-api'));
            await press(control('Storybook', 'open'));

            expect(peerList).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, {
                folderId: folder.id,
                workspaceId: workspace.id,
            });
            expect(desktopList).not.toHaveBeenCalled();
            expect(open.mock.calls).toEqual([['http://localhost:3000'], ['http://localhost:6006']]);
            expect(command).not.toHaveBeenCalled();
        } finally {
            serversOf(peer).dispose();
        }
    });

    it('lists a link with its address under the name and Open alone, that opens it whether or not its port answers', async () => {
        await setup({ states: ['stopped', 'stopped'], links: true });
        await render(<Card />);
        await advance(0);

        expect(controls('Jira board')).toEqual([{ action: 'open', disabled: false }]);
        expect(controls('Storybook')).toEqual([{ action: 'open', disabled: false }]);
        expect(rowOf('Jira board')?.textContent).toContain('jira.example.com/boards/12');
        // A link has no dot and no second address at its end: what it says is under its name.
        expect(rowOf('Storybook')?.querySelector('[data-tone]')).toBeNull();

        await press(control('Storybook', 'open'));

        expect(command).toHaveBeenCalledWith({ type: 'navigate', url: 'http://localhost:6006' });
    });

    it.each(['navigate', 'browser-new-tab'] as const)(
        'opens launch links inside the browser for %s despite system preferences',
        async mode => {
            await setup({ states: ['stopped', 'stopped'], links: true });
            const destinations = browserPreference.destinations;
            const open = vi.spyOn(window, 'open').mockReturnValue(null);
            browserPreference.setWeb('system');
            browserPreference.setLocal('system');

            try {
                await render(<Card mode={mode} />);
                await advance(0);
                await press(control('Jira board', 'open'));
                await press(control('Storybook', 'open'));

                expect(command.mock.calls).toEqual([
                    [{ type: mode === 'navigate' ? 'navigate' : 'new', url: 'https://jira.example.com/boards/12' }],
                    [{ type: mode === 'navigate' ? 'navigate' : 'new', url: 'http://localhost:6006' }],
                ]);
                expect(open).not.toHaveBeenCalled();
            } finally {
                browserPreference.setWeb(destinations.web);
                browserPreference.setLocal(destinations.local);
            }
        }
    );

    it('draws a link with the icon of its site once that site was opened, and the link mark for a site that was not', async () => {
        siteIcons.clear();
        siteIcons.remember('https://jira.example.com/anything', 'data:image/png;base64,iVBORw0KGgo=');
        await setup({ states: ['stopped', 'stopped'], links: true });
        await render(<Card />);
        await advance(0);

        const icon = (name: string) => rowOf(name)?.querySelector('img[data-site-icon]')?.getAttribute('src');

        expect(['Jira board', 'Storybook', 'buzz-api'].map(icon)).toEqual([
            'data:image/png;base64,iVBORw0KGgo=',
            undefined,
            undefined,
        ]);
        // The one that has no icon yet still has its own mark, so every row has one.
        expect(rowOf('Storybook')?.querySelector('svg')).not.toBeNull();

        siteIcons.clear();
    });

    it('leaves a command with no address out of the card, since Play on it shows a terminal and not a page', async () => {
        await setup({ states: ['stopped', 'stopped', 'stopped'], links: true, commands: true });
        await render(<Card />);
        await advance(0);

        const types = [...container.querySelectorAll('[role="row"]')].map(row => row.getAttribute('data-server-type'));

        expect(types).toEqual(['server', 'server', 'link', 'link']);
        expect(rowOf('bun-install')).toBeUndefined();
        expect(container.textContent).not.toContain('Add a server to run or a link to open');
    });

    it('says to add a server or a link when the project lists only commands, and still opens the file from the settings button', async () => {
        await setup({ states: ['stopped', 'stopped', 'stopped'], commands: true });
        const all = (await transport.listServers(FIXTURE_PROJECT_ID, FOLDER)).servers;

        vi.spyOn(transport, 'listServers').mockResolvedValue({
            servers: all.filter(server => server.name === 'bun-install'),
            problems: [],
        });
        await render(<Card />);
        await advance(0);

        expect(container.querySelector('[role="row"]')).toBeNull();
        expect(container.textContent).toBe(
            'Run a server to preview your app, or enter a URLAdd a server to run or a link to open'
        );
        expect(container.querySelector('button[aria-label="Edit commands and links"]')).not.toBeNull();
    });

    it('opens the shared Edit menu from the settings button next to the hint', async () => {
        await setup({ states: ['stopped', 'stopped'] });
        await render(<Card />);
        await advance(0);

        await press(container.querySelector('[aria-label="Edit commands and links"]'));
        await advance(0);
        await press(menuItem(m.desktop_workspace_commands_open_file()));

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.clowdy/launch.json']);
    });

    it('opens a separate New chat draft when asking the agent from the Browser settings button', async () => {
        await setup({ states: ['stopped', 'stopped'] });
        await render(<Card />);
        await advance(0);

        await press(container.querySelector('[aria-label="Edit commands and links"]'));
        await advance(0);
        await press(menuItem(m.desktop_workspace_commands_add_link()));

        const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
        expect(ui.draft).toBe(true);
        expect(docToPlainText(ui.newChatDrafts.get(ui.draftId!)!.doc)).toBe('Add a link to .clowdy/launch.json: ');
    });

    it('opens a card with the address, the command and the state of a server when its row is hovered', async () => {
        await setup();
        await render(<Card />);
        await advance(0);

        await act(async () => void rowOf('buzz-api')?.dispatchEvent(new Event('pointerenter')));
        await advance(500);

        const details = document.querySelector('[role="tooltip"]');

        expect(details?.textContent).toContain('buzz-api');
        expect(details?.textContent).toContain('localhost:3000');
        expect(details?.querySelector('code')?.textContent).toBe('bun run --cwd apps/api dev');
        expect(details?.textContent).toContain('Not running');
        // The state is a word in the corner of the header, with the dot of the port, and the header is separated from the details under it.
        const header = details?.querySelector('[data-separated]');
        expect(header?.textContent).toBe('buzz-apiNot running');
        expect(header?.querySelector('[data-tone="neutral"]')?.textContent).toBe('Not running');
        // The address has no dot of its own: it is an address, and every detail has the icon of what it is.
        const rows = [...(details?.querySelectorAll('p') ?? [])].filter(line => line.querySelector('svg'));
        expect(rows.map(line => line.textContent)).toEqual([
            'localhost:3000',
            'bun run --cwd apps/api dev',
            expect.stringContaining('car-rental'),
        ]);
        expect(rows.some(line => line.querySelector('[data-tone]'))).toBe(false);
        // The native tooltips of a title are not used: the card is the one place of the details.
        expect(container.querySelector('[title]')).toBeNull();
    });

    it('says a running server is running in the corner of its card, and a long reason below the details', async () => {
        await setup({ states: ['running', 'failed'], problem: true });
        await render(<Card />);
        await advance(0);

        await act(async () => void rowOf('buzz-api')?.dispatchEvent(new Event('pointerenter')));
        await advance(500);
        expect(document.querySelector('[role="tooltip"] [data-separated] [data-tone="success"]')?.textContent).toBe(
            'Running'
        );

        await act(async () => void rowOf('buzz-api')?.dispatchEvent(new Event('pointerleave')));
        await advance(300);
        await act(async () => void rowOf('buzz-web')?.dispatchEvent(new Event('pointerenter')));
        await advance(500);
        const failed = document.querySelector('[role="tooltip"]');
        expect(failed?.querySelector('[data-separated] [data-tone]')?.textContent).toBe('Exited');
        // The daemon's own phrase is the last line, whole, under the details.
        expect(failed?.lastElementChild?.textContent).toMatch(/\S/);
        expect(failed?.lastElementChild?.matches('[data-separated], p:has(svg)')).toBe(false);
    });

    it('puts the icon of a link’s site before its name in the card, and a globe before where it leads', async () => {
        siteIcons.clear();
        siteIcons.remember('https://jira.example.com/anything', 'data:image/png;base64,iVBORw0KGgo=');
        await setup({ states: ['stopped', 'stopped'], links: true });
        await render(<Card />);
        await advance(0);

        await act(async () => void rowOf('Jira board')?.dispatchEvent(new Event('pointerenter')));
        await advance(500);

        const details = document.querySelector('[role="tooltip"]');
        const header = details?.querySelector('[data-separated]');
        expect(header?.querySelector('img[data-site-icon]')?.getAttribute('src')).toBe(
            'data:image/png;base64,iVBORw0KGgo='
        );
        expect(header?.textContent).toBe('Jira board');
        // A link is not run: it has no state in the corner, no command and no folder.
        expect(header?.querySelector('[data-tone]')).toBeNull();
        expect(details?.textContent).toBe('Jira boardhttps://jira.example.com/boards/12');
        expect(details?.querySelector('code')).toBeNull();
        expect(details?.querySelectorAll('p svg')).toHaveLength(1);

        siteIcons.clear();
    });

    it('starts a server when Play is pressed and loads it in the tab once it answers', async () => {
        await setup();
        await render(<Card />);
        await advance(0);

        await press(control('buzz-api', 'start'));
        expect(command).not.toHaveBeenCalled();

        await advance(SERVERS_POLL_MS + 600);

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'navigate', url: 'http://localhost:3000' });
    });

    it('opens a running server in the tab when its row is pressed', async () => {
        await setup({ states: ['stopped', 'running'] });
        await render(<Card />);
        await advance(0);

        await press(rowOf('buzz-web'));

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'navigate', url: 'http://localhost:5280' });
    });

    it('leaves a tab alone that the person loaded while the server was starting', async () => {
        await setup();
        await render(<Card />);
        await advance(0);

        await press(control('buzz-api', 'start'));
        await render(null);
        await advance(SERVERS_POLL_MS + 600);

        expect(command).not.toHaveBeenCalled();
    });

    it('says why a start did not happen, where the row would otherwise look the same', async () => {
        await setup();
        vi.spyOn(transport, 'startServer').mockRejectedValue(new Error('No terminal could be made'));
        await render(<Card />);
        await advance(0);

        await press(control('buzz-api', 'start'));
        await advance(0);

        expect(rowOf('buzz-api')?.textContent).toContain('No terminal could be made');
        expect(control('buzz-api', 'start')?.disabled).toBe(false);
        expect(command).not.toHaveBeenCalled();
    });

    it('forgets the refusal of a start once the server has been started elsewhere and stopped again', async () => {
        await setup();
        vi.spyOn(transport, 'startServer').mockRejectedValueOnce(new Error('No terminal could be made'));
        await render(<Card />);
        await advance(0);

        await press(control('buzz-api', 'start'));
        await advance(0);

        expect(rowOf('buzz-api')?.textContent).toContain('No terminal could be made');

        await transport.startServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api');
        await advance(SERVERS_POLL_MS + 600);
        await transport.stopServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api');
        await advance(SERVERS_POLL_MS);

        expect(rowOf('buzz-api')?.textContent).not.toContain('No terminal could be made');
    });

    it('draws nothing but the page colour until the list has been read', async () => {
        await setup();
        vi.spyOn(transport, 'listServers').mockReturnValue(new Promise(() => undefined));
        await render(<Card />);
        await advance(SERVERS_POLL_MS);

        const overlay = container.querySelector('[data-browser-page-overlay]');

        expect([overlay?.textContent, container.querySelector('[data-action]')]).toEqual(['', null]);
    });

    it('hides the native page under it only when it covers one', async () => {
        await setup();
        vi.spyOn(transport, 'listServers').mockReturnValue(new Promise(() => undefined));
        await render(<Card coversPage={false} />);

        expect(container.querySelector('[aria-label="New tab"]')?.hasAttribute('data-browser-page-overlay')).toBe(
            false
        );
    });

    it('says in a card as tall as one row to add a server to a project that lists none, and adds it from the settings button', async () => {
        await setup({ none: true });
        await render(<Card />);
        await advance(0);

        expect(container.querySelector('[role="row"]')).toBeNull();
        expect(container.querySelector('[aria-label="Edit commands and links"]')).toBeNull();
        // The same hint as with servers, then the card with what to do in it, and no button of its own: the settings button at the end of the hint's line adds the first server.
        expect(container.textContent).toBe(
            'Run a server to preview your app, or enter a URLAdd a server to run or a link to open'
        );
        expect([...container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual([
            'Add a command or link',
        ]);

        await press(container.querySelector('button[aria-label="Add a command or link"]'));
        await advance(0);
        await press(menuItem(m.desktop_workspace_commands_open_file()));

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.clowdy/launch.json']);
    });

    it('names an unreadable launch file with its reason and opens it, next to the servers that could be read', async () => {
        await setup({ problem: true });
        await render(<Card />);
        await advance(0);

        expect(container.querySelectorAll('[role="row"]')).toHaveLength(2);
        expect(container.textContent).toContain('.claude/launch.json');

        await press([...container.querySelectorAll('button')].find(button => button.textContent === 'Open file'));

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.claude/launch.json']);
    });
});

describe('what the empty tab card says under a name', () => {
    const surface = () => <Card />;
    const listed = async () => (await transport.listServers(FIXTURE_PROJECT_ID, FOLDER)).servers;

    it('says what the daemon names as the holder of the port of a server it cannot stop', async () => {
        await setup({ states: ['external'] });
        await render(surface());
        await advance(0);

        const [held] = await listed();

        expect(rowOf('buzz-api')?.textContent).toContain(held.problem!);
        expect(rowOf('buzz-api')?.textContent).not.toContain(SERVERS_EXTERNAL_NOTE);
    });

    it('says that something outside Clowdy runs it when the daemon names no holder', async () => {
        await setup({ states: ['external'] });
        const list = transport.listServers.bind(transport);

        vi.spyOn(transport, 'listServers').mockImplementation(async (...args) => {
            const result = await list(...args);

            return { ...result, servers: result.servers.map(server => ({ ...server, problem: null })) };
        });
        await render(surface());
        await advance(0);

        expect(rowOf('buzz-api')?.textContent).toContain(SERVERS_EXTERNAL_NOTE);
    });

    it('says that nothing answers yet under a server that keeps starting, which can still be stopped', async () => {
        await setup({ states: ['starting'], silent: true });
        await render(surface());
        await advance(0);

        const [silent] = await listed();

        expect(rowOf('buzz-api')?.textContent).toContain(silent.problem!);
        expect(controls('buzz-api').map(({ action }) => action)).toEqual(['output', 'stop']);
    });

    it('keeps the rows and says that the list could not be refreshed once a read fails', async () => {
        await setup({ states: ['running'] });
        await render(surface());
        await advance(0);

        expect(container.textContent).not.toContain(SERVERS_STALE_NOTE);

        vi.spyOn(transport, 'listServers').mockRejectedValue(new Error('offline'));
        await advance(SERVERS_POLL_MS);

        expect({
            note: container.textContent?.includes(SERVERS_STALE_NOTE),
            rows: controls('buzz-api').length > 0 && controls('buzz-web').length > 0,
        }).toEqual({ note: true, rows: true });
    });
});

/** The lines of text a row draws for its server, name first: what is left of the row once its controls and its port are taken away. */
function copyOf(row: Element | null | undefined): string[] {
    const start = (row?.querySelector('[role="gridcell"]') ?? row)?.firstElementChild;

    return [...(start?.querySelectorAll('*') ?? [])]
        .filter(element => [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim()))
        .map(element => element.textContent ?? '');
}

describe('the rows of the empty tab card', () => {
    const surface = () => <Card />;
    const listed = async () => (await transport.listServers(FIXTURE_PROJECT_ID, FOLDER)).servers;

    it.each([
        ['stopped', SERVER_CAPTIONS.stopped],
        ['starting', SERVER_CAPTIONS.starting],
        ['running', SERVER_CAPTIONS.running],
        ['external', SERVERS_EXTERNAL_NOTE],
        ['failed', SERVER_CAPTIONS.failed],
        ['invalid', SERVER_CAPTIONS.invalid],
    ] as const)('draw the name and one caption, and nothing more, for a server that is %s', async (state, plain) => {
        await setup({ states: [state] });
        const read = vi.spyOn(transport, 'listServers');

        await render(surface());
        await advance(0);

        // What the daemon says of a server that cannot run, or ended, or is held, is its own phrase; the plain caption stands where it has none.
        const [server] = await listed();

        expect(read).toHaveBeenCalled();
        expect(copyOf(rowOf('buzz-api'))).toEqual(['buzz-api', server.problem ?? plain]);
    });

    it('shimmer the caption of a server that is starting, with no bar in the row', async () => {
        await setup({ states: ['starting', 'running'] });
        await render(surface());
        await advance(0);

        const shimmering = (name: string) =>
            [...(rowOf(name)?.querySelectorAll('[style*="--shimmer-duration"]') ?? [])].map(item => item.textContent);

        expect(shimmering('buzz-api')).toEqual([SERVER_CAPTIONS.starting]);
        expect(shimmering('buzz-web')).toEqual([]);
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
    });

    it('keep their one caption while Play is pressed and the server comes up', async () => {
        await setup();
        await render(surface());
        await advance(0);

        const lines = [copyOf(rowOf('buzz-api'))];

        await press(control('buzz-api', 'start'));
        lines.push(copyOf(rowOf('buzz-api')));
        await advance(SERVERS_POLL_MS + 600);
        lines.push(copyOf(rowOf('buzz-api')));

        expect(lines).toEqual([
            ['buzz-api', SERVER_CAPTIONS.stopped],
            ['buzz-api', SERVER_CAPTIONS.starting],
            ['buzz-api', SERVER_CAPTIONS.running],
        ]);
    });

    it('say that a running server was edited since it started on the same line', async () => {
        await setup({ states: ['running'] });
        const list = transport.listServers.bind(transport);

        vi.spyOn(transport, 'listServers').mockImplementation(async (...args) => {
            const result = await list(...args);

            return { ...result, servers: result.servers.map(server => ({ ...server, changed: true })) };
        });
        await render(surface());
        await advance(0);

        expect(copyOf(rowOf('buzz-api'))).toEqual(['buzz-api', `${SERVER_CAPTIONS.running}, ${SERVER_CHANGED_NOTE}`]);
    });

    it('hold the icon level with the middle of both lines, and draw every control at one size', async () => {
        await setup({ states: ['running', 'failed'] });
        await render(surface());
        await advance(0);

        const glyphs = (name: string) =>
            [...(rowOf(name)?.querySelectorAll('[data-action] svg') ?? [])].map(svg => svg.getAttribute('width'));

        expect({
            centered: rowOf('buzz-api')?.getAttribute('data-align'),
            icon: rowOf('buzz-api')?.querySelector('svg:not([data-action] svg)') !== null,
            running: glyphs('buzz-api'),
            failed: glyphs('buzz-web'),
        }).toEqual({
            centered: 'center',
            icon: true,
            running: [`${SERVER_CONTROL_GLYPH}`, `${SERVER_CONTROL_GLYPH}`],
            failed: [`${SERVER_CONTROL_GLYPH}`, `${SERVER_CONTROL_GLYPH}`],
        });
    });
});
