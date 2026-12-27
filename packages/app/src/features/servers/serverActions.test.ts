// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { type PlaceRef, TransportError } from '../../daemon/transport';
import { RootStore } from '../../stores';
import { browserPreference } from '../browser/browserPreference';
import { onHostedBrowserLink } from '../browser/hostedBrowserLinks';
import { chatPlace, type Place } from '../sidePanel/currentPlace';
import { terminalsStoreOf } from '../terminal/useTerminalsStore';
import {
    openServer,
    type ServerContext,
    START_WAIT_MS,
    serverFailure,
    showServerOutput,
    startServer,
    stopServer,
    whyNotOpen,
    whyNotOpenRemoteServer,
} from './serverActions';
import { SERVERS_POLL_MS, serversOf } from './serversStore';

import type { ServerInfo, ServerList } from '@clowdy/protocol';
import type { FixtureServersOptions } from '../../daemon/fixtureServers';

vi.mock('@clowdy/components/Toast', () => ({
    toast: {
        progress: vi.fn(() => ({ update: vi.fn(), close: vi.fn() })),
        error: vi.fn(),
        success: vi.fn(),
    },
}));

let transport: FixtureTransport;
let root: RootStore;
let folder: Place;
let worktree: Place;

it('opens reachable web links from an enrolled machine and rejects its loopback addresses', () => {
    const check = (url: string) => whyNotOpenRemoteServer({ kind: 'link', status: 'running', url } as ServerInfo);
    expect(check('https://dev.example.test/app')).toBeUndefined();
    expect(check('http://192.168.0.10:3000')).toBeUndefined();
    expect(check('http://localhost:3000')).toBe('Use an address reachable from this computer');
    expect(check('http://[::ffff:127.0.0.1]:3000')).toBe('Use an address reachable from this computer');
    expect(check('file:///private/app')).toBe('This link can’t be used');
});

const memoryStorage = () => {
    const data: Record<string, string> = {};

    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => void (data[key] = value),
    };
};

async function setup(servers?: FixtureServersOptions) {
    transport = new FixtureTransport({
        data: withFixtureWorkspace(createFixtureData()),
        servers: { startDelayMs: 500, ...servers },
    });
    root = new RootStore(transport, { storage: memoryStorage() });
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);

    const project = root.selectedProject!;
    const { folders } = project.project;

    folder = { folder: folders[0] };
    worktree = chatPlace(folders, project.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!);
}

const context = (where: Place): ServerContext => ({ root, projectId: FIXTURE_PROJECT_ID, place: where });
const FOLDER = { folderId: 'fld_car_rental' };
const place = { ...FOLDER, workspaceId: 'wks_ab12cd34' };
const serverOf = async (name: string, where: PlaceRef = place): Promise<ServerInfo> =>
    (await transport.listServers(FIXTURE_PROJECT_ID, where)).servers.find(candidate => candidate.name === name)!;
const ui = () => root.ui.forProject(FIXTURE_PROJECT_ID);
const toasts = () => ({
    progress: vi.mocked(toast.progress),
    error: vi.mocked(toast.error),
    success: vi.mocked(toast.success),
});

beforeEach(async () => {
    localStorage.clear();
    vi.clearAllMocks();
    await setup();
});

afterEach(async () => {
    for (const modal of Modal.opened) await act(async () => modal.close(false));
    serversOf(transport).dispose();
    root.dispose();
    window.desktop = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
});

describe('command inputs', () => {
    const revision = 'a'.repeat(64);

    async function openCommandInputs() {
        await setup({ commands: true });
        const start = vi.spyOn(transport, 'startServer');
        const server = await serverOf('bun-install');
        const result = startServer(context(worktree), {
            ...server,
            inputPrompt: { revision, fields: [{ id: 'target', label: 'Target', default: 'preview' }] },
        });
        const dialog = await vi.waitFor(() => {
            const found = document.querySelector('[role="dialog"][aria-label="bun-install"]');
            expect(found).not.toBeNull();

            return found!;
        });

        return { dialog, start, result };
    }

    it('prefills the configured value and submits it only when Run is pressed', async () => {
        const { dialog, start, result } = await openCommandInputs();
        expect(dialog.querySelector('input')?.value).toBe('preview');
        expect(start).not.toHaveBeenCalled();

        await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());

        expect(await result).toEqual({ ok: true });
        expect(start).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, 'bun-install', {
            revision,
            values: { target: 'preview' },
        });
    });

    it('cancels the dialog without submitting a start request', async () => {
        const { dialog, start, result } = await openCommandInputs();
        const cancel = [...dialog.querySelectorAll('button')].find(button => button.textContent === m.common_cancel());

        await act(async () => cancel!.click());

        expect(await result).toMatchObject({ ok: false, cancelled: true });
        expect(start).not.toHaveBeenCalled();
    });
});

describe('starting a server', () => {
    it('starts it in the chat’s worktree and waits, in a toast with a bar of unknown length, until the port answers, then says it runs and stops reading', async () => {
        vi.useFakeTimers();

        const start = vi.spyOn(transport, 'startServer');
        const read = vi.spyOn(transport, 'listServers');
        const finished = startServer(context(worktree), await serverOf('buzz-api'));

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);

        expect(await finished).toEqual({ ok: true });
        expect(start).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, 'buzz-api');
        expect(toasts().progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ initialValue: null }));
        expect(vi.mocked(toasts().progress).mock.results[0].value.close).toHaveBeenCalledOnce();
        expect(toasts().success).toHaveBeenCalledOnce();
        expect(toasts().error).not.toHaveBeenCalled();
        expect((await serverOf('buzz-api')).status).toBe('running');

        // Nothing draws the place now, so nothing reads it.
        read.mockClear();
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 5);
        expect(read).not.toHaveBeenCalled();
    });

    it('refuses a port that something else holds, with a toast and the port in the message, and starts nothing', async () => {
        await setup({ states: ['external'] });

        const result = await startServer(context(folder), await serverOf('buzz-api', FOLDER));

        expect(result).toEqual({ ok: false, message: expect.stringContaining('3000') });
        expect(toasts().error).toHaveBeenCalledOnce();
        expect(toasts().success).not.toHaveBeenCalled();
        expect(vi.mocked(toasts().progress).mock.results[0].value.close).toHaveBeenCalledOnce();
    });

    it('ends in the server’s own reason, with a way to its output, when the server dies while the toast waits', async () => {
        vi.useFakeTimers();

        let reads = 0;

        const row = (status: ServerInfo['status']): ServerInfo => ({
            name: 'buzz-api',
            command: 'bun dev',
            cwd: '',
            port: 3000,
            url: 'http://localhost:3000',
            file: '.clowdy/launch.json',
            status,
            problem: status === 'failed' ? 'Exited with code 1' : null,
            terminalId: status === 'stopped' ? null : 'trm_1',
            kind: 'server',
            changed: false,
        });
        const lists: ServerList[] = ['stopped', 'starting', 'failed'].map(status => ({
            servers: [row(status as ServerInfo['status'])],
            problems: [],
        }));

        vi.spyOn(transport, 'startServer').mockResolvedValue(row('starting'));
        vi.spyOn(transport, 'listServers').mockImplementation(async () => lists[Math.min(lists.length - 1, reads++)]);

        const finished = startServer(context(folder), row('stopped'));

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 2);

        expect(await finished).toEqual({ ok: false, message: 'Exited with code 1' });
        expect(toasts().error).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                message: 'Exited with code 1',
                action: expect.objectContaining({ onPress: expect.any(Function) }),
            })
        );
    });

    it('waits for the entry that runs, not for an invalid one that repeats its name', async () => {
        vi.useFakeTimers();

        const base = await serverOf('buzz-api');
        const invalid: ServerInfo = { ...base, status: 'invalid', problem: 'No command', terminalId: null };
        let reads = 0;

        vi.spyOn(transport, 'startServer').mockResolvedValue({ ...base, status: 'starting' });
        vi.spyOn(transport, 'listServers').mockImplementation(async () => ({
            servers: [invalid, { ...base, status: reads++ === 0 ? 'starting' : 'running' }],
            problems: [],
        }));

        const finished = startServer(context(folder), base);

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 2);

        expect(await finished).toEqual({ ok: true });
        expect(toasts().success).toHaveBeenCalledOnce();
    });

    it('lets go of the toast after a minute of waiting and leaves the row saying it is still starting', async () => {
        vi.useFakeTimers();

        vi.spyOn(transport, 'startServer').mockResolvedValue({ ...(await serverOf('buzz-api')), status: 'starting' });

        const list = await transport.listServers(FIXTURE_PROJECT_ID, place);

        vi.spyOn(transport, 'listServers').mockResolvedValue({
            ...list,
            servers: list.servers.map(server => ({ ...server, status: 'starting' as const })),
        });

        const finished = startServer(context(worktree), list.servers[0]);

        await vi.advanceTimersByTimeAsync(START_WAIT_MS + SERVERS_POLL_MS);

        expect(await finished).toMatchObject({ ok: false });
        expect(toasts().error).not.toHaveBeenCalled();
        expect(toasts().success).not.toHaveBeenCalled();
        expect(vi.mocked(toasts().progress).mock.results[0].value.close).toHaveBeenCalledOnce();
    });

    it('shows the terminal of a command that names no address, with no wait and no toast about it', async () => {
        const server = await serverOf('buzz-api');
        const start = transport.startServer.bind(transport);

        vi.spyOn(transport, 'startServer').mockImplementation(async (...args) => ({
            ...(await start(...args)),
            port: null,
            url: null,
        }));

        expect(await startServer(context(worktree), server)).toEqual({ ok: true });

        const started = await serverOf('buzz-api');

        expect(terminalsStoreOf(transport).activeOf(FIXTURE_PROJECT_ID, place.folderId, place.workspaceId)?.id).toBe(
            started.terminalId
        );
        expect({ open: ui().sidePanelOpen, tab: ui().sidePanelTab }).toEqual({ open: true, tab: 'terminal' });
        expect(toasts().success).not.toHaveBeenCalled();
        expect(toasts().error).not.toHaveBeenCalled();
    });

    it('shows the terminal at once for a server with an address too when the surface asks, and goes on waiting for the address', async () => {
        const server = await serverOf('buzz-api');
        const finished = startServer(context(worktree), server, { showOutput: true });

        await vi.waitFor(() => expect(ui().sidePanelTab).toBe('terminal'));
        expect(toasts().success).not.toHaveBeenCalled();

        expect(await finished).toEqual({ ok: true });
        expect(toasts().success).toHaveBeenCalledOnce();
    });

    it('shows the output and says that it finished when a server with an address ends before it answers', async () => {
        const list = transport.listServers.bind(transport);

        vi.spyOn(transport, 'listServers').mockImplementation(async (...args) => {
            const result = await list(...args);

            return {
                ...result,
                servers: result.servers.map(row =>
                    row.name === 'buzz-api' && row.status === 'starting' ? { ...row, status: 'finished' } : row
                ),
            };
        });

        expect(await startServer(context(worktree), await serverOf('buzz-api'))).toEqual({
            ok: false,
            message: 'buzz-api finished before it answered',
        });
        expect(ui().sidePanelTab).toBe('terminal');
        expect(toasts().error).not.toHaveBeenCalled();
    });

    it('asks nothing of the daemon for a worktree that is not made yet', async () => {
        const server = await serverOf('buzz-api');
        const start = vi.spyOn(transport, 'startServer');
        const read = vi.spyOn(transport, 'listServers');
        const unmade = { folder: worktree.folder, workspace: { ...worktree.workspace!, ready: false } };

        expect(await startServer(context(unmade), server)).toMatchObject({ ok: false });
        expect([start, read, toasts().progress].map(call => call.mock.calls.length)).toEqual([0, 0, 0]);
    });
});

describe('stopping a server', () => {
    it('ends it in its own place and reads the place again, so its row says stopped', async () => {
        const stop = vi.spyOn(transport, 'stopServer');
        const key = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };
        const store = serversOf(transport);

        store.observe(key);
        await store.start(key, 'buzz-web');

        expect(await stopServer(context(worktree), await serverOf('buzz-web'))).toEqual({ ok: true });
        expect(stop).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, 'buzz-web');
        expect(store.of(key).rows[1].server.status).toBe('stopped');
    });

    it('tells, with a toast and in the result, that a program it did not start is not its to stop', async () => {
        await setup({ states: ['external'] });

        const result = await stopServer(context(folder), await serverOf('buzz-api', FOLDER));

        expect(result).toEqual({ ok: false, message: expect.stringContaining('3000') });
        expect(toasts().error).toHaveBeenCalledOnce();
    });
});

describe('why a start or a stop was refused', () => {
    const refusal = (status: number, details?: unknown, message = 'The daemon’s own words') =>
        new TransportError(message, status, undefined, details);

    it('names the port of a busy one, whichever of the two was asked', () => {
        const busy = refusal(409, { reason: 'external', port: 3000 });

        expect([serverFailure(busy, 'start'), serverFailure(busy, 'stop')]).toEqual([
            expect.stringContaining('3000'),
            expect.stringContaining('3000'),
        ]);
        expect(serverFailure(busy, 'start')).not.toBe(serverFailure(busy, 'stop'));
    });

    it('gives the entry’s problem as the daemon words it, and the limit and a missing entry a phrase of their own', () => {
        expect(serverFailure(refusal(400, undefined, 'No command: set runtimeExecutable or program'), 'start')).toBe(
            'No command: set runtimeExecutable or program'
        );

        const limit = serverFailure(refusal(409, { reason: 'limit' }), 'start');
        const gone = serverFailure(refusal(404, { reason: 'unlisted' }), 'start');

        expect(new Set([limit, gone, 'The daemon’s own words']).size).toBe(3);
    });

    it('does not say that the entry is gone when the place of the server is, and keeps the daemon’s ids out of the phrase', () => {
        const entry = serverFailure(refusal(404, { reason: 'unlisted' }, 'Server nope does not exist'), 'start');
        const place = serverFailure(refusal(404, undefined, 'Workspace wks_gone does not exist'), 'start');

        expect(place).not.toBe(entry);
        expect(place).not.toContain('wks_gone');
    });

    it('passes on the message of a failure that is not a refusal of the daemon', () => {
        expect(serverFailure(new Error('fetch failed'), 'start')).toBe('fetch failed');
    });
});

describe('opening a server', () => {
    const command = vi.fn();
    const bridge = () => {
        command.mockReset().mockResolvedValue({});
        window.desktop = { browser: { command } } as unknown as typeof window.desktop;
    };
    const running = async (): Promise<ServerInfo> => ({
        ...(await serverOf('buzz-api')),
        status: 'running',
        url: 'http://localhost:3000/app',
    });

    beforeEach(bridge);

    it('loads the address the daemon gave, as it gave it, in the selected tab of the browser panel the surface is in', async () => {
        expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), 'navigate')).toEqual({ ok: true });

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'navigate', url: 'http://localhost:3000/app' });
        expect(ui().sidePanelOpen).toBe(false);
    });

    it('shows the browser panel and opens a new tab there, from a surface that is not the panel', async () => {
        expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), 'new-tab')).toEqual({ ok: true });

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'new', url: 'http://localhost:3000/app' });
        expect({ open: ui().sidePanelOpen, tab: ui().sidePanelTab }).toEqual({ open: true, tab: 'browser' });
    });

    describe('of another device', () => {
        const REACHABLE = 'http://192.168.0.10:3000/app';
        const refusal = { ok: false, message: 'Use an address reachable from this computer' };
        const open = vi.fn();
        const opened = vi.fn();
        let stop = () => undefined as unknown;

        beforeEach(() => {
            open.mockReset();
            opened.mockReset();
            vi.spyOn(window, 'open').mockImplementation(open);
            const local = root.panelPlaceBinding(FIXTURE_PROJECT_ID)!;
            const remote = Object.assign(Object.create(local), { isLocal: false, daemonId: 'enrolled:c:a' });
            vi.spyOn(root, 'panelPlaceBinding').mockReturnValue(remote);
            stop = onHostedBrowserLink(
                { uiProjectId: FIXTURE_PROJECT_ID, daemonId: 'enrolled:c:a', nativeProjectId: local.project.id },
                opened
            );
        });

        afterEach(() => {
            stop();
            browserPreference.setLocal('clowdy');
            browserPreference.setWeb('system');
            vi.restoreAllMocks();
        });

        it.each(['navigate', 'browser-new-tab', 'new-tab'] as const)(
            'refuses its localhost without an explicit transport, whatever the link preference (%s)',
            async mode => {
                for (const preference of ['system', 'clowdy'] as const) {
                    browserPreference.setLocal(preference);
                    expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), mode)).toEqual(refusal);
                }
                expect(await root.browserSettings.setEnabled(false)).toBe(true);
                expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), mode)).toEqual(refusal);
                expect([open, opened, command].map(call => call.mock.calls.length)).toEqual([0, 0, 0]);
            }
        );

        it('opens a reachable address in the panel of that device, or where the person sends web links', async () => {
            const server = { ...(await running()), url: REACHABLE };
            browserPreference.setWeb('clowdy');
            expect(await openServer(root, FIXTURE_PROJECT_ID, server, 'new-tab')).toEqual({ ok: true });
            expect(opened).toHaveBeenCalledExactlyOnceWith(REACHABLE);
            expect(command).not.toHaveBeenCalled();
            browserPreference.setWeb('system');
            expect(await openServer(root, FIXTURE_PROJECT_ID, server, 'new-tab')).toEqual({ ok: true });
            expect(open).toHaveBeenCalledExactlyOnceWith(REACHABLE, '_blank', 'noopener');
        });

        it('does not open a server of this computer in the panel of that device', async () => {
            expect(
                await openServer(root, FIXTURE_PROJECT_ID, await running(), 'new-tab', root.transport)
            ).toMatchObject({ ok: false });
            expect([open, opened, command].map(call => call.mock.calls.length)).toEqual([0, 0, 0]);
        });

        it('refuses localhost of a device that cannot be told', async () => {
            vi.mocked(root.panelPlaceBinding).mockReturnValue(undefined);
            browserPreference.setLocal('system');
            expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), 'new-tab')).toEqual(refusal);
            expect(
                await openServer(root, FIXTURE_PROJECT_ID, await running(), 'new-tab', new FixtureTransport())
            ).toEqual(refusal);
            expect([open, command].map(call => call.mock.calls.length)).toEqual([0, 0]);
        });
    });

    it('leaves the panel alone and hands the address to the system browser when local links go there', async () => {
        const open = vi.spyOn(window, 'open').mockReturnValue(null);
        browserPreference.setLocal('system');

        try {
            expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), 'new-tab')).toEqual({ ok: true });

            expect(open).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/app', '_blank', 'noopener');
            expect({ opened: command.mock.calls.length, panel: ui().sidePanelOpen }).toEqual({
                opened: 0,
                panel: false,
            });

            // The servers card inside the panel loads into the panel, whatever the choice.
            expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), 'navigate')).toEqual({ ok: true });
            expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'navigate', url: 'http://localhost:3000/app' });
        } finally {
            browserPreference.setLocal('clowdy');
            open.mockRestore();
        }
    });

    it.each([
        ['a server with no address', (server: ServerInfo) => ({ server: { ...server, url: null } })],
        [
            'a server that does not answer yet',
            (server: ServerInfo) => ({ server: { ...server, status: 'starting' as const } }),
        ],
        ['no project', (server: ServerInfo) => ({ server, projectId: null })],
        [
            'a window with no browser',
            (server: ServerInfo) => ({ server, prepare: () => void (window.desktop = undefined) }),
        ],
    ])('is a no-op with a reason for %s', async (_name, refuse) => {
        const refusal: { server: ServerInfo; projectId?: null; prepare?: () => void } = refuse(await running());
        const { server, prepare } = refusal;
        const projectId = refusal.projectId === null ? undefined : FIXTURE_PROJECT_ID;

        prepare?.();

        const reason = whyNotOpen(projectId, server);

        expect(reason).toEqual(expect.any(String));
        expect(await openServer(root, projectId, server, 'new-tab')).toEqual({ ok: false, message: reason });
        expect({ opened: command.mock.calls.length, panel: ui().sidePanelOpen }).toEqual({ opened: 0, panel: false });
    });

    it('can be opened when the daemon says the port is held by another program, since that is the server', async () => {
        expect(whyNotOpen(FIXTURE_PROJECT_ID, { ...(await running()), status: 'external' })).toBeUndefined();
        // A link opens whether or not its port answers, and not while it cannot be used.
        expect(
            whyNotOpen(FIXTURE_PROJECT_ID, { ...(await running()), kind: 'link', status: 'stopped' })
        ).toBeUndefined();
        expect(whyNotOpen(FIXTURE_PROJECT_ID, { ...(await running()), kind: 'link', status: 'invalid' })).toBe(
            'This link can’t be used'
        );
    });

    it('says so, and gives a result, when the browser refuses the address', async () => {
        command.mockRejectedValue(new Error('refused'));

        expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), 'navigate')).toMatchObject({ ok: false });
        expect(toasts().error).toHaveBeenCalledOnce();
    });

    describe('while the built-in browser is turned off', () => {
        const open = vi.fn();

        beforeEach(async () => {
            open.mockReset();
            vi.spyOn(window, 'open').mockImplementation(open);
            expect(await root.browserSettings.setEnabled(false)).toBe(true);
        });

        afterEach(() => vi.restoreAllMocks());

        it.each(['navigate', 'new-tab'] as const)(
            'opens the address in the system browser, as the window opens any link, for %s',
            async mode => {
                expect(await openServer(root, FIXTURE_PROJECT_ID, await running(), mode)).toEqual({ ok: true });

                expect(open).toHaveBeenCalledExactlyOnceWith('http://localhost:3000/app', '_blank', 'noopener');
                expect(command).not.toHaveBeenCalled();
                expect({ open: ui().sidePanelOpen, tab: ui().sidePanelTab }).toEqual({ open: false, tab: 'files' });
            }
        );

        it('does not need a browser in the window, and keeps every other reason', async () => {
            window.desktop = undefined;

            const server = await running();

            expect(whyNotOpen(FIXTURE_PROJECT_ID, server, false)).toBeUndefined();
            expect(whyNotOpen(FIXTURE_PROJECT_ID, server, true)).toBe('The browser is available in the desktop app');
            expect(whyNotOpen(FIXTURE_PROJECT_ID, { ...server, url: null }, false)).toBe('This server has no address');
            expect(whyNotOpen(undefined, server, false)).toBe('No project is open');
            expect(await openServer(root, FIXTURE_PROJECT_ID, server, 'new-tab')).toEqual({ ok: true });
            expect(open).toHaveBeenCalledOnce();
        });

        it('opens nothing for a server that cannot be opened', async () => {
            const server = await running();

            expect(
                await openServer(root, FIXTURE_PROJECT_ID, { ...server, status: 'starting' }, 'new-tab')
            ).toMatchObject({ ok: false });
            expect(open).not.toHaveBeenCalled();
        });
    });
});

describe('showing a server’s output', () => {
    it('chooses its terminal in the Terminal tab of its place and shows the tab, though the window read its shells before the server started', async () => {
        const terminals = terminalsStoreOf(transport);

        await terminals.load(FIXTURE_PROJECT_ID);
        await transport.startServer(FIXTURE_PROJECT_ID, place, 'buzz-api');

        const server = await serverOf('buzz-api');

        expect(terminals.sessions).toEqual([]);
        expect(await showServerOutput({ ...context(worktree), transport: root.transport }, server)).toEqual({
            ok: true,
        });

        expect(terminals.activeOf(FIXTURE_PROJECT_ID, place.folderId, place.workspaceId)?.id).toBe(server.terminalId);
        expect(ui().sidePanelPlace?.daemonId).toBe(root.daemons.primaryId);
        expect({ open: ui().sidePanelOpen, tab: ui().sidePanelTab, place: ui().sidePanelPlace?.workspace?.id }).toEqual(
            {
                open: true,
                tab: 'terminal',
                place: 'wks_ab12cd34',
            }
        );
    });

    it('chooses the server’s terminal even when the place has a shell of its own, which was chosen before', async () => {
        const terminals = terminalsStoreOf(transport);
        const shell = await terminals.start(FIXTURE_PROJECT_ID, place.folderId, undefined, place.workspaceId);

        await transport.startServer(FIXTURE_PROJECT_ID, place, 'buzz-web');

        const server = await serverOf('buzz-web');

        expect(terminals.activeOf(FIXTURE_PROJECT_ID, place.folderId, place.workspaceId)).toBe(shell);

        await showServerOutput(context(worktree), server);

        expect(terminals.activeOf(FIXTURE_PROJECT_ID, place.folderId, place.workspaceId)?.id).toBe(server.terminalId);
    });

    it('does nothing for a server with no terminal, and says so with a toast for one whose terminal is gone', async () => {
        const stopped = await serverOf('buzz-api');

        expect(await showServerOutput(context(worktree), stopped)).toMatchObject({ ok: false });
        expect(ui().sidePanelOpen).toBe(false);

        const gone = { ...stopped, status: 'running' as const, terminalId: 'trm_gone' };

        expect(await showServerOutput(context(worktree), gone)).toMatchObject({ ok: false });
        expect(toasts().error).toHaveBeenCalledOnce();
        expect(ui().sidePanelOpen).toBe(false);
    });

    it('permits reachable links on an enrolled daemon and blocks loopback links', () => {
        const remoteTransport = Object.assign(transport, { isLocal: false });
        const reachable = { kind: 'link', status: 'running', url: 'https://dev.example.test/app' } as ServerInfo;
        const loopback = { kind: 'link', status: 'running', url: 'http://localhost:3000' } as ServerInfo;
        expect(whyNotOpen(FIXTURE_PROJECT_ID, reachable, false, remoteTransport)).toBeUndefined();
        expect(whyNotOpen(FIXTURE_PROJECT_ID, loopback, false, remoteTransport)).toBe(
            'Use an address reachable from this computer'
        );
    });
});
