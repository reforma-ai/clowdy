// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { remoteEnvironments } from '../remote/remoteStore';
import { SERVER_CAPTIONS, SERVER_CHANGED_NOTE, SERVER_CONTROL_GLYPH } from '../servers/serverRows';
import {
    SERVERS_EXTERNAL_NOTE,
    SERVERS_POLL_MS,
    SERVERS_REMOTE_NOTE,
    SERVERS_STALE_NOTE,
    serversOf,
} from '../servers/serversStore';
import { BrowserServersCard } from './BrowserServers';
import { ServersMenuContent } from './BrowserServersMenu';

import type { FixtureServersOptions } from '../../daemon/fixtureServers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Opening a file in the Files tab loads the file manager and its editor, which is not what these tests are about.
vi.mock('../files/openInFiles', () => ({ openInFiles: vi.fn().mockResolvedValue(true) }));

// The babel plugin that makes the app's components observers does not run under Vitest.
const Card = observer(BrowserServersCard);
const Menu = observer(ServersMenuContent);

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

/** The row of a server, in the card (`row`) or the menu (`menuitem`). */
const rowOf = (name: string) =>
    [...container.querySelectorAll('[role="row"], [role="menuitem"]')].find(row => row.textContent?.includes(name));
/** The buttons a row offers, by what they do, in the order they are drawn. */
const controls = (name: string) =>
    [...(rowOf(name)?.querySelectorAll<HTMLButtonElement>('[data-action]') ?? [])].map(button => ({
        action: button.dataset.action,
        disabled: button.disabled,
    }));
const control = (name: string, action: string) =>
    rowOf(name)?.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);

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
    remoteEnvironments.state = undefined;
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

        expect(controls('buzz-api')).toEqual([
            { action: 'open', disabled: false },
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

    it('opens the launch file from the settings button next to the hint', async () => {
        await setup({ states: ['stopped', 'stopped'] });
        await render(<Card />);
        await advance(0);

        await press(container.querySelector('[aria-label="Edit servers"]'));

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.clowdy/launch.json']);
    });

    it('shows the command and the folder a server runs in when its name is hovered', async () => {
        await setup();
        await render(<Card />);
        await advance(0);

        // The label's own span holds the tooltip's span, which is the one that takes the hover.
        const name = [...container.querySelectorAll('[role="row"] span')]
            .filter(span => span.textContent === 'buzz-api')
            .at(-1);

        // React Aria opens a tooltip on hover only once it has seen a pointer move.
        await act(async () => {
            const mouse = { bubbles: true, pointerType: 'mouse', isPrimary: true } as const;

            name?.dispatchEvent(new PointerEvent('pointermove', mouse));
            name?.dispatchEvent(new PointerEvent('pointerover', mouse));
        });
        await advance(1000);

        expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('bun run --cwd apps/api dev');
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

    it('says in a card as tall as one row to add a server to a project that lists none, and adds it from the settings button', async () => {
        await setup({ none: true });
        await render(<Card />);
        await advance(0);

        expect(container.querySelector('[role="row"]')).toBeNull();
        expect(container.querySelector('[aria-label="Edit servers"]')).toBeNull();
        // The same hint as with servers, then the card with what to do in it, and no button of its own: the settings button at the end of the hint's line adds the first server.
        expect(container.textContent).toBe(
            'Run a server to preview your app, or enter a URLAdd a server to run it here'
        );
        expect([...container.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))).toEqual([
            'Add server',
        ]);

        await press(container.querySelector('button[aria-label="Add server"]'));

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

    it('says what a remote host cannot do, with no server and no button, and reads nothing', async () => {
        await setup();
        const read = vi.spyOn(transport, 'listServers');

        remoteEnvironments.state = { activeId: 'server', environments: [], status: { state: 'idle' } };
        await render(<Card />);
        await advance(SERVERS_POLL_MS * 2);

        expect([container.textContent, container.querySelector('button')]).toEqual([SERVERS_REMOTE_NOTE, null]);
        expect(read).not.toHaveBeenCalled();
    });
});

describe.each([
    ['the empty tab card', () => <Card />],
    ['the Servers popover', () => <Menu isEmptyTab={() => true} close={vi.fn()} />],
])('what %s says under a name', (_surface, surface) => {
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
        expect(controls('buzz-api').map(({ action }) => action)).toEqual(['stop']);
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

describe.each([
    ['the empty tab card', () => <Card />],
    ['the Servers popover', () => <Menu isEmptyTab={() => true} close={vi.fn()} />],
])('the rows of %s', (_surface, surface) => {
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

describe('the Servers popover', () => {
    const rendered = (isEmptyTab: boolean, close = vi.fn()) =>
        render(<Menu isEmptyTab={() => isEmptyTab} close={close} />);

    it('lists the same servers with the controls of their states, and Add server', async () => {
        await setup({ states: ['running', 'failed'] });
        await rendered(true);
        await advance(0);

        expect(controls('buzz-api').map(({ action }) => action)).toEqual(['open', 'stop']);
        expect(controls('buzz-web').map(({ action }) => action)).toEqual(['output', 'start']);
        expect(container.querySelector('[role="menu"]')?.lastElementChild?.textContent).toBe('Add server');
    });

    it('closes, starts the server and loads it in the empty tab', async () => {
        await setup();
        const close = vi.fn();

        await rendered(true, close);
        await advance(0);
        await press(control('buzz-api', 'start'));
        await advance(SERVERS_POLL_MS + 600);

        expect(close).toHaveBeenCalledOnce();
        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'navigate', url: 'http://localhost:3000' });
    });

    it('loads a started server in a new tab when the tab shows a page, so the page stays', async () => {
        await setup();
        await rendered(false);
        await advance(0);
        await press(control('buzz-api', 'start'));
        await advance(SERVERS_POLL_MS + 600);

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'new', url: 'http://localhost:3000' });
    });

    it('stops a server without closing, and gives an entry that cannot run a Play that is off', async () => {
        await setup({ states: ['running', 'invalid'] });
        const close = vi.fn();

        await rendered(true, close);
        await advance(0);

        expect(control('buzz-web', 'start')?.disabled).toBe(true);

        await press(control('buzz-api', 'stop'));
        await advance(0);

        expect([close.mock.calls.length, controls('buzz-api').map(({ action }) => action)]).toEqual([0, ['start']]);
    });

    it('names an unreadable launch file with its reason and opens it', async () => {
        await setup({ problem: true });

        await rendered(true);
        await advance(0);

        const item = rowOf('.claude/launch.json');

        expect(item?.textContent).toContain('Couldn’t read .claude/launch.json');

        await press(item);

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.claude/launch.json']);
    });

    it('turns Open off for a running server when the window has no browser', async () => {
        await setup({ states: ['running', 'stopped'] });
        delete (window as { desktop?: unknown }).desktop;
        await rendered(true);
        await advance(0);

        expect(controls('buzz-api')).toEqual([
            { action: 'open', disabled: true },
            { action: 'stop', disabled: false },
        ]);
    });

    it('says what a remote host cannot do in place of the rows, and offers no Add server', async () => {
        await setup();
        remoteEnvironments.state = { activeId: 'server', environments: [], status: { state: 'idle' } };
        await rendered(true);
        await advance(0);

        // Nothing else is in the menu: no server, no button, no Add server.
        expect([container.textContent, container.querySelector('button, [data-action]')]).toEqual([
            SERVERS_REMOTE_NOTE,
            null,
        ]);
    });
});
