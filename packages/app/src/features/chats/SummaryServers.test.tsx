// @vitest-environment happy-dom
import { docToPlainText, plainTextToDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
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
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { SERVER_CAPTIONS, SERVER_CHANGED_NOTE, SERVER_CONTROL_GLYPH } from '../servers/serverRows';
import { SERVERS_EXTERNAL_NOTE, SERVERS_POLL_MS, SERVERS_STALE_NOTE, serversOf } from '../servers/serversStore';
import { chatPlace } from '../sidePanel/currentPlace';
import { SummaryServers } from './SummaryServers';
import { ComposerBannerVariantContext } from './summaryContext';

import type { ServerList } from '@clowdy/protocol';
import type { FixtureServersOptions } from '../../daemon/fixtureServers';
import type { Transport } from '../../daemon/transport';

vi.mock('@clowdy/components/Toast', () => ({
    toast: {
        progress: vi.fn(() => ({ update: vi.fn(), close: vi.fn() })),
        error: vi.fn(),
        success: vi.fn(),
    },
}));
vi.mock('../files/openInFiles', () => ({ openInFiles: vi.fn(async () => true) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The commands and links group of Info, on the fixture project: the chat c-9 works in the worktree wks_ab12cd34 of Car Rental, whose launch file lists buzz-api on 3000 and buzz-web on 5280. The test
 * build has no MobX observer plugin, so the group is made an observer here, to be drawn again as the list is read.
 */

const PLACE = { folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let transport: FixtureTransport;

const ObservedServers = observer(SummaryServers);
const Group = observer(function Group() {
    const project = root.selectedProject!;
    const place = chatPlace(project.project.folders, project.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!);

    return (
        <ComposerBannerVariantContext value="popover">
            <ObservedServers place={place} />
        </ComposerBannerVariantContext>
    );
});

async function setup(servers?: FixtureServersOptions, wrap?: (base: Transport) => Transport) {
    transport = new FixtureTransport({
        data: withFixtureWorkspace(createFixtureData()),
        servers: { startDelayMs: 500, ...servers },
    });
    root = new RootStore(wrap ? wrap(transport) : transport);
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const draw = async () => {
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={root}>
                <Group />
            </RootStoreProvider>
        );
    });
    await advance(0);
};
const press = (target: Element) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const pressEnter = (target: HTMLElement) =>
    act(async () => {
        target.focus();
        const enter = { bubbles: true, cancelable: true, key: 'Enter' };
        target.dispatchEvent(new KeyboardEvent('keydown', enter));
        target.dispatchEvent(new KeyboardEvent('keyup', enter));
    });

const group = () => container.querySelector('[role="group"][aria-label="Commands and links"]');
const rows = () => [...container.querySelectorAll<HTMLElement>('[data-testid="server-row"]')];
const row = (name: string) => rows().find(candidate => candidate.textContent?.startsWith(name))!;
const control = (name: string, label: string) =>
    row(name).querySelector<HTMLButtonElement>(`button[aria-label="${label} ${name}"]`);
const ui = () => root.ui.forProject(FIXTURE_PROJECT_ID);
const listed = async (): Promise<ServerList> => transport.listServers(FIXTURE_PROJECT_ID, PLACE);
const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes(label));
const editButton = () =>
    group()?.querySelector<HTMLButtonElement>(`button[aria-label="${m.desktop_workspace_edit_commands_and_links()}"]`);

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    localStorage.clear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    serversOf(transport).dispose();
    root.dispose();
    window.desktop = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
});

describe('what the group draws', () => {
    it('lists the servers of the chat’s worktree, each with the dot of its state and no address, and Play when it is stopped', async () => {
        await setup();
        const read = vi.spyOn(transport, 'listServers');

        await draw();

        expect(read).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, PLACE);
        expect(
            rows().map(item => ({
                name: item.textContent?.match(/^buzz-(?:api|web)/)?.[0],
                address: item.textContent?.includes('localhost'),
                dot: item.querySelector('[data-tone]')?.getAttribute('data-tone'),
                play: item.querySelector(`button[aria-label^="Play"]`)?.getAttribute('aria-label'),
            }))
        ).toEqual([
            { name: 'buzz-api', address: false, dot: 'neutral', play: 'Play buzz-api' },
            { name: 'buzz-web', address: false, dot: 'neutral', play: 'Play buzz-web' },
        ]);
    });

    it('shows the group and its edit action for a project without commands or scripts', async () => {
        await setup({ none: true });
        const read = vi.spyOn(transport, 'listServers');

        await draw();

        expect(read).toHaveBeenCalledOnce();
        expect(
            group()?.querySelector(`button[aria-label="${m.desktop_workspace_edit_commands_and_links()}"]`)
        ).toBeInstanceOf(HTMLButtonElement);
    });

    it('shows an empty group while reading the launch configuration', async () => {
        await setup(undefined, base => overrideTransport(base, { listServers: () => new Promise(() => undefined) }));

        await draw();

        expect(group()).not.toBeNull();
        expect(rows()).toEqual([]);
    });

    it('does not show inline package.json scripts in Info and keeps No commands or links when empty', async () => {
        await setup({ none: true });
        const files = transport.fileSystem(FIXTURE_PROJECT_ID, PLACE.folderId, PLACE.workspaceId);
        await files.write('package.json', '{ "packageManager": "bun@1.4.4", "scripts": { "dev": "vite" } }');

        await draw();
        await advance(0);

        expect(group()?.textContent).not.toContain('Scripts in package.json');
        expect(group()?.textContent).toContain(m.desktop_conversation_no_commands_or_links());
    });

    it.each([
        ['a click', press],
        ['Enter', pressEnter],
    ] as const)(
        'adds an offered script from the Edit menu with %s without running it or opening the editor',
        async (_input, activate) => {
            await setup({ none: true });
            const files = transport.fileSystem(FIXTURE_PROJECT_ID, PLACE.folderId, PLACE.workspaceId);
            await files.write('package.json', '{ "packageManager": "bun@1.4.4", "scripts": { "dev": "vite" } }');
            const start = vi.spyOn(transport, 'startServer');

            await draw();
            await press(editButton()!);
            await advance(0);

            const submenu = menuItem(m.desktop_workspace_commands_add_from_package())!;
            expect(submenu).toBeDefined();
            await act(async () => {
                submenu.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })
                );
            });
            await advance(0);

            const add = document.querySelector<HTMLElement>(
                `[aria-label="${m.desktop_conversation_package_scripts()}"] [role="menuitem"][data-key="dev"]`
            )!;
            expect(add).toBeDefined();
            await activate(add);
            await advance(0);

            const file = await files.read('.clowdy/launch.json');
            expect(file.kind === 'text' && JSON.parse(file.text)).toEqual({
                version: '0.0.1',
                configurations: [{ name: 'dev', runtimeExecutable: 'bun', runtimeArgs: ['run', 'dev'] }],
            });
            expect(start).not.toHaveBeenCalled();
            expect(openInFiles).not.toHaveBeenCalled();
        }
    );

    it('disables Add from package.json when reopened while a script write is in flight', async () => {
        await setup({ none: true });
        const files = transport.fileSystem(FIXTURE_PROJECT_ID, PLACE.folderId, PLACE.workspaceId);
        await files.write('package.json', '{ "packageManager": "bun@1.4.4", "scripts": { "dev": "vite" } }');
        const originalWrite = files.write.bind(files);
        let releaseWrite!: () => void;
        vi.spyOn(files, 'write').mockImplementation(
            async (...args) =>
                await new Promise<Awaited<ReturnType<typeof originalWrite>>>(resolve => {
                    releaseWrite = () => void originalWrite(...args).then(resolve);
                })
        );

        await draw();
        await press(editButton()!);
        await advance(0);

        const submenu = menuItem(m.desktop_workspace_commands_add_from_package())!;
        await act(async () => {
            submenu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        });
        await advance(0);

        const add = document.querySelector<HTMLElement>(
            `[aria-label="${m.desktop_conversation_package_scripts()}"] [role="menuitem"][data-key="dev"]`
        )!;
        await press(add);
        await advance(0);

        await press(editButton()!);
        await advance(0);
        expect(menuItem(m.desktop_workspace_commands_add_from_package())?.getAttribute('aria-disabled')).toBe('true');

        releaseWrite();
        await advance(0);
        expect(menuItem(m.desktop_workspace_commands_add_from_package())?.getAttribute('aria-disabled')).not.toBe(
            'true'
        );
    });

    it('offers Stop, and no Play, for a server that is starting', async () => {
        await setup({ states: ['starting'] });

        await draw();

        expect({
            stop: control('buzz-api', 'Stop') !== null,
            play: control('buzz-api', 'Play') !== null,
            status: row('buzz-api').dataset.status,
        }).toEqual({ stop: true, play: false, status: 'starting' });
    });

    it('draws a server, a command and a link with their own icons, and gives each only what it can do', async () => {
        await setup({ states: ['stopped', 'stopped', 'stopped'], links: true, commands: true });

        await draw();

        const names = ['buzz-api', 'bun-install', 'Jira board'];
        const actions = (name: string) =>
            [...row(name).querySelectorAll<HTMLElement>('[data-action]')].map(button => button.dataset.action);

        expect(names.map(name => row(name).dataset.serverType)).toEqual(['server', 'command', 'link']);
        // A server and a command are played, a link is opened and never played, and a command has no address to show.
        expect(names.map(actions)).toEqual([['start'], ['start'], ['open']]);
        expect(row('bun-install').querySelector('[data-tone]')).toBeNull();
        // The three leading icons are three different drawings.
        expect(new Set(names.map(name => row(name).querySelector('svg')?.innerHTML)).size).toBe(3);
    });

    it('shimmers the name of a server that is starting, on one line and with no bar', async () => {
        await setup({ states: ['starting', 'running'] });

        await draw();

        const shimmering = (name: string) =>
            [...row(name).querySelectorAll('[style*="--shimmer-duration"]')].map(item => item.textContent);

        expect(shimmering('buzz-api')).toEqual(['buzz-api']);
        expect(shimmering('buzz-web')).toEqual([]);
        expect(row('buzz-api').textContent).not.toContain('Starting');
        expect(container.querySelector('[role="progressbar"]')).toBeNull();
    });

    it('gives a failed server Play again and the reason it ended', async () => {
        await setup({ states: ['failed'] });

        await draw();

        const [failed] = (await listed()).servers;

        expect({
            play: control('buzz-api', 'Play') !== null,
            reason: row('buzz-api').textContent?.includes(failed.problem!),
        }).toEqual({ play: true, reason: true });
    });

    it('draws an entry that cannot run with its reason and a Play that is off', async () => {
        await setup({ states: ['invalid'] });

        await draw();

        const [invalid] = (await listed()).servers;

        expect({
            status: row('buzz-api').dataset.status,
            reason: row('buzz-api').textContent?.includes(invalid.problem!),
            controls: [...row('buzz-api').querySelectorAll('button')].map(button => button.disabled),
        }).toEqual({ status: 'invalid', reason: true, controls: [true] });
    });

    it('offers no Stop for a server that something else runs', async () => {
        await setup({ states: ['external'] });

        await draw();

        expect({
            stop: control('buzz-api', 'Stop') !== null,
            play: control('buzz-api', 'Play') !== null,
            status: row('buzz-api').dataset.status,
        }).toEqual({ stop: false, play: false, status: 'external' });
    });
});

/** The lines of text a row draws for its server, name first: what is left of the row once its address and its controls are taken away. */
function copyOf(item: Element): string[] {
    const start = item.querySelector('[role="gridcell"]')?.firstElementChild;

    return [...(start?.querySelectorAll('*') ?? [])]
        .filter(element => [...element.childNodes].some(node => node.nodeType === 3 && node.textContent?.trim()))
        .map(element => element.textContent ?? '');
}

describe('the rows of the group', () => {
    it.each([
        ['stopped', undefined],
        ['starting', undefined],
        ['running', undefined],
        ['external', SERVERS_EXTERNAL_NOTE],
        ['failed', SERVER_CAPTIONS.failed],
        ['invalid', SERVER_CAPTIONS.invalid],
    ] as const)(
        'draw the name alone for a plain server and a caption only for one with something to say: %s',
        async (state, plain) => {
            await setup({ states: [state] });

            await draw();

            // What the daemon says of a server that cannot run, or ended, or is held, is its own phrase; the plain caption stands where it has none.
            const [server] = (await listed()).servers;

            expect(copyOf(row('buzz-api'))).toEqual(
                plain === undefined && server.problem === null ? ['buzz-api'] : ['buzz-api', server.problem ?? plain!]
            );
        }
    );

    it('stay on one line while Play is pressed and the server comes up', async () => {
        await setup();
        await draw();

        const lines = [copyOf(row('buzz-api'))];

        await press(control('buzz-api', 'Play')!);
        lines.push(copyOf(row('buzz-api')));
        await advance(SERVERS_POLL_MS + 600);
        lines.push(copyOf(row('buzz-api')));

        expect(lines).toEqual([['buzz-api'], ['buzz-api'], ['buzz-api']]);
    });

    it('draw a link with no address, no dot and Open alone', async () => {
        await setup({ states: ['stopped', 'stopped'], links: true });
        await draw();

        const jira = row('Jira board');

        expect(copyOf(jira)).toEqual(['Jira board']);
        expect(jira.textContent).not.toContain('jira.example.com');
        expect(jira.querySelector('[data-tone]')).toBeNull();
        expect([...jira.querySelectorAll('[data-action]')].map(button => button.getAttribute('data-action'))).toEqual([
            'open',
        ]);
    });

    it('say that a running server was edited since it started on the same line', async () => {
        await setup({ states: ['running'] }, base =>
            overrideTransport(base, {
                listServers: async (...args) => {
                    const list = await base.listServers(...args);

                    return { ...list, servers: list.servers.map(server => ({ ...server, changed: true })) };
                },
            })
        );

        await draw();

        expect(copyOf(row('buzz-api'))).toEqual(['buzz-api', `${SERVER_CAPTIONS.running}, ${SERVER_CHANGED_NOTE}`]);
    });

    it('draw Play and Stop at the size of the other icons of a row', async () => {
        await setup({ states: ['running', 'stopped'] });

        await draw();

        const glyph = (name: string, label: string) =>
            control(name, label)?.querySelector('svg')?.getAttribute('width');

        expect([glyph('buzz-api', 'Stop'), glyph('buzz-web', 'Play')]).toEqual([
            `${SERVER_CONTROL_GLYPH}`,
            `${SERVER_CONTROL_GLYPH}`,
        ]);
    });
});

describe('what the group says under a name', () => {
    it('says what the daemon names as the holder of the port of a server it cannot stop', async () => {
        await setup({ states: ['external'] });

        await draw();

        const [held] = (await listed()).servers;

        expect(row('buzz-api').textContent).toContain(held.problem!);
        expect(row('buzz-api').textContent).not.toContain(SERVERS_EXTERNAL_NOTE);
    });

    it('says that something outside Clowdy runs it when the daemon names no holder', async () => {
        await setup({ states: ['external'] }, base =>
            overrideTransport(base, {
                listServers: async (...args) => {
                    const list = await base.listServers(...args);

                    return { ...list, servers: list.servers.map(server => ({ ...server, problem: null })) };
                },
            })
        );

        await draw();

        expect(row('buzz-api').textContent).toContain(SERVERS_EXTERNAL_NOTE);
    });

    it('says that nothing answers yet under a server that keeps starting, which can still be stopped', async () => {
        await setup({ states: ['starting'], silent: true });

        await draw();

        const [silent] = (await listed()).servers;

        expect(row('buzz-api').textContent).toContain(silent.problem!);
        expect({ stop: control('buzz-api', 'Stop') !== null, status: row('buzz-api').dataset.status }).toEqual({
            stop: true,
            status: 'starting',
        });
    });

    it('keeps the rows and says that the list could not be refreshed once a read fails', async () => {
        let failing = false;

        await setup({ states: ['running'] }, base =>
            overrideTransport(base, {
                listServers: (...args) => (failing ? Promise.reject(new Error('offline')) : base.listServers(...args)),
            })
        );
        await draw();

        expect(group()?.textContent).not.toContain(SERVERS_STALE_NOTE);

        failing = true;
        await advance(SERVERS_POLL_MS);

        expect({ note: group()?.textContent?.includes(SERVERS_STALE_NOTE), rows: rows().length }).toEqual({
            note: true,
            rows: 2,
        });
    });
});

describe('what the controls do', () => {
    it('starts a server on Play and offers Stop once it answers', async () => {
        await setup();
        const start = vi.spyOn(transport, 'startServer');

        await draw();
        await press(control('buzz-api', 'Play')!);
        await advance(SERVERS_POLL_MS);

        expect(start).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, PLACE, 'buzz-api');
        expect({ stop: control('buzz-api', 'Stop') !== null, status: row('buzz-api').dataset.status }).toEqual({
            stop: true,
            status: 'running',
        });
    });

    it('starts a failed server again on Play', async () => {
        await setup({ states: ['failed'] });
        const start = vi.spyOn(transport, 'startServer');

        await draw();
        await press(control('buzz-api', 'Play')!);
        await advance(SERVERS_POLL_MS);

        expect(start).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, PLACE, 'buzz-api');
        expect(row('buzz-api').dataset.status).toBe('running');
    });

    it('stops a running server on Stop and offers Play again', async () => {
        await setup({ states: ['running'] });
        const stop = vi.spyOn(transport, 'stopServer');

        await draw();
        await press(control('buzz-api', 'Stop')!);
        await advance(0);

        expect(stop).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, PLACE, 'buzz-api');
        expect({ play: control('buzz-api', 'Play') !== null, status: row('buzz-api').dataset.status }).toEqual({
            play: true,
            status: 'stopped',
        });
    });

    it('opens a running server in a new tab of the Browser panel when its row is pressed', async () => {
        await setup({ states: ['running'] });
        const command = vi.fn(async () => undefined);

        window.desktop = { browser: { command } } as unknown as typeof window.desktop;

        await draw();
        await press(row('buzz-api'));

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'new', url: 'http://localhost:3000' });
        expect(ui().sidePanelTab).toBe('browser');
    });

    it('stops a running server on Stop without also opening it', async () => {
        await setup({ states: ['running'] });
        const command = vi.fn(async () => undefined);
        const stop = vi.spyOn(transport, 'stopServer');

        window.desktop = { browser: { command } } as unknown as typeof window.desktop;

        await draw();
        await press(control('buzz-api', 'Stop')!);
        await advance(0);

        expect({ stops: stop.mock.calls.length, opens: command.mock.calls.length }).toEqual({ stops: 1, opens: 0 });
    });

    it('opens a server that something else runs when its row is pressed', async () => {
        await setup({ states: ['external'] });
        const command = vi.fn(async () => undefined);

        window.desktop = { browser: { command } } as unknown as typeof window.desktop;

        await draw();
        await press(row('buzz-api'));

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'new', url: 'http://localhost:3000' });
    });

    it('opens nothing when a stopped server’s row is pressed', async () => {
        await setup();
        const command = vi.fn(async () => undefined);

        window.desktop = { browser: { command } } as unknown as typeof window.desktop;

        await draw();
        await press(row('buzz-api'));

        expect(command).not.toHaveBeenCalled();
    });

    it('opens nothing for a running server that has no address', async () => {
        await setup({ states: ['running'] }, base =>
            overrideTransport(base, {
                listServers: async (...args) => {
                    const list = await base.listServers(...args);

                    return { ...list, servers: list.servers.map(server => ({ ...server, url: null })) };
                },
            })
        );
        const command = vi.fn(async () => undefined);

        window.desktop = { browser: { command } } as unknown as typeof window.desktop;

        await draw();
        await press(row('buzz-api'));

        expect({
            command: command.mock.calls.length,
            address: row('buzz-api').textContent?.includes('localhost'),
        }).toEqual({
            command: 0,
            address: false,
        });
    });
});

describe('the heading of the group', () => {
    it('opens the launch file from the Edit menu', async () => {
        await setup();

        await draw();
        await press(editButton()!);
        await advance(0);
        await press(menuItem(m.desktop_workspace_commands_open_file())!);

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.clowdy/launch.json']);
    });

    it('says so in a toast when the file cannot be opened', async () => {
        await setup();
        vi.mocked(openInFiles).mockResolvedValueOnce(false);

        await draw();
        await press(editButton()!);
        await advance(0);
        await press(menuItem(m.desktop_workspace_commands_open_file())!);

        expect(vi.mocked(toast.error)).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Couldn’t open the launch file' })
        );
    });

    it.each([
        [
            'detect commands and servers',
            () => m.desktop_workspace_commands_detect(),
            'Inspect this project and configure its dev servers and commands in .clowdy/launch.json',
        ],
        [
            'add a dev server',
            () => m.desktop_workspace_commands_add_server(),
            'Add a dev server to .clowdy/launch.json: ',
        ],
        ['add a command', () => m.desktop_workspace_commands_add_command(), 'Add a command to .clowdy/launch.json: '],
        ['add a link', () => m.desktop_workspace_commands_add_link(), 'Add a link to .clowdy/launch.json: '],
    ] as const)(
        'opens a separate New chat draft without sending when asking agent to %s',
        async (_name, getLabel, expectedPrompt) => {
            await setup();
            const existing = ui().newChatDrafts.createWithDoc(
                null,
                { mode: 'existing', path: '/Users/dev/Clowdy/workspaces/car-rental/ab12cd34/car-rental' },
                plainTextToDoc('Keep this existing draft')
            );
            const createCommand = vi.spyOn(transport, 'command');
            await draw();

            await press(editButton()!);
            await advance(0);
            await press(menuItem(getLabel())!);

            expect(ui().draft).toBe(true);
            expect(ui().draftId).not.toBe(existing.id);
            expect(ui().draftWorkspace).toEqual({
                mode: 'existing',
                path: '/Users/dev/Clowdy/workspaces/car-rental/ab12cd34/car-rental',
            });
            const created = ui().newChatDrafts.get(ui().draftId!)!;
            expect(docToPlainText(created.doc)).toBe(expectedPrompt);
            expect(docToPlainText(ui().newChatDrafts.get(existing.id)!.doc)).toBe('Keep this existing draft');
            expect(createCommand).not.toHaveBeenCalled();
        }
    );
});

describe('the controls of a row', () => {
    it('are the buttons of its state and no menu that repeats them, on a click or a right click', async () => {
        await setup({ states: ['running', 'failed'] });

        await draw();
        await act(async () => {
            row('buzz-api').dispatchEvent(
                new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })
            );
        });
        await advance(0);

        expect({
            running: [...row('buzz-api').querySelectorAll<HTMLElement>('[data-action]')].map(
                button => button.dataset.action
            ),
            failed: [...row('buzz-web').querySelectorAll<HTMLElement>('[data-action]')].map(
                button => button.dataset.action
            ),
            more: container.querySelector('button[aria-label^="More for"]'),
            menu: document.querySelector('[role="menu"]'),
        }).toEqual({ running: ['output', 'stop'], failed: ['output', 'start'], more: null, menu: null });
    });

    it('are the small buttons of the rest of the panel', async () => {
        await setup({ states: ['running', 'stopped'] });

        await draw();

        expect(
            [...container.querySelectorAll<HTMLElement>('[data-action]')].map(button => button.dataset.size)
        ).toEqual(['xs', 'xs', 'xs']);
    });

    it('open a card with the details of the row when it is hovered, the command and the folder for a command and the address for a link', async () => {
        await setup({ states: ['running', 'stopped'], links: true });
        await draw();

        const details = async (name: string) => {
            await act(async () => void row(name).dispatchEvent(new Event('pointerenter')));
            await advance(500);

            const card = document.querySelector('[role="tooltip"]');

            await act(async () => void row(name).dispatchEvent(new Event('pointerleave')));
            await advance(300);

            return card;
        };

        const server = await details('buzz-api');
        const link = await details('Jira board');

        expect(server?.querySelector('code')?.textContent).toBe('bun run --cwd apps/api dev');
        expect(server?.textContent).toContain('localhost:3000');
        expect(server?.textContent).toContain('apps/api');
        expect(server?.textContent).toContain(SERVER_CAPTIONS.running);
        expect(link?.textContent).toContain('https://jira.example.com/boards/12');
        expect(link?.querySelector('code')).toBeNull();
        expect(container.querySelector('[title]')).toBeNull();
    });

    it('show the output of a failed server', async () => {
        await setup({ states: ['failed'] });

        await draw();
        await press(control('buzz-api', 'Show output of')!);
        await advance(0);

        expect(ui().sidePanelTab).toBe('terminal');
    });

    it('put a dot before the address that is green while the port answers, red once the server failed and grey otherwise', async () => {
        await setup({ states: ['running', 'failed'] });

        await draw();

        const tone = (name: string) => row(name).querySelector('[data-tone]')?.getAttribute('data-tone');

        expect([tone('buzz-api'), tone('buzz-web')]).toEqual(['success', 'danger']);
    });
});

describe('a launch file that cannot be read', () => {
    const problemRow = () => container.querySelector<HTMLElement>('[data-testid="server-file-problem"]')!;

    it('is a row with the reason, beside the servers of the other file', async () => {
        await setup({ problem: true });

        await draw();

        const [problem] = (await listed()).problems;

        expect({
            servers: rows().length,
            file: problemRow().textContent?.includes(problem.file),
            reason: problemRow().textContent?.includes(problem.problem),
        }).toEqual({
            servers: 2,
            file: true,
            reason: true,
        });
    });

    it('opens the file in the Files tab on its action', async () => {
        await setup({ problem: true });

        await draw();
        await press(problemRow().querySelector('button')!);

        expect(openInFiles).toHaveBeenCalledExactlyOnceWith(
            root,
            FIXTURE_PROJECT_ID,
            expect.objectContaining({ workspace: expect.objectContaining({ id: 'wks_ab12cd34' }) }),
            '.claude/launch.json'
        );
    });

    it('says so in a toast when the file cannot be opened', async () => {
        await setup({ problem: true });
        vi.mocked(openInFiles).mockResolvedValueOnce(false);

        await draw();
        await press(problemRow().querySelector('button')!);

        expect(vi.mocked(toast.error)).toHaveBeenCalledOnce();
    });

    it('is the whole group for a project with no server in a file that can be read', async () => {
        await setup({ none: true, problem: true });

        await draw();

        expect({
            servers: rows().length,
            problems: container.querySelectorAll('[data-testid="server-file-problem"]').length,
        }).toEqual({
            servers: 0,
            problems: 1,
        });
    });
});

describe('reading', () => {
    it('reads the place only while the group is drawn', async () => {
        await setup();
        const read = vi.spyOn(transport, 'listServers');

        await advance(SERVERS_POLL_MS * 3);
        expect(read).not.toHaveBeenCalled();

        await draw();
        await advance(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(2);

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        await advance(SERVERS_POLL_MS * 5);

        expect(read).toHaveBeenCalledTimes(2);
    });
});
