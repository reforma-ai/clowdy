// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { SERVERS_POLL_MS, type ServerPlaceKey, ServersStore } from './serversStore';

import type { ServerInfo, ServerList } from '@clowdy/protocol';

const FOLDER: ServerPlaceKey = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental' };
const WORKTREE: ServerPlaceKey = { ...FOLDER, workspaceId: 'wks_ab12cd34' };

let transport: FixtureTransport;
let store: ServersStore;
let hidden = false;

/** The window is hidden or shown, and tells so as the browser does. */
const setHidden = (value: boolean) => {
    hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    transport = new FixtureTransport({
        data: withFixtureWorkspace(createFixtureData()),
        servers: { startDelayMs: 500 },
    });
    store = new ServersStore(transport, () => false);
});

afterEach(() => {
    store.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('the servers of a place', () => {
    it('lists the example servers of the chat’s place, and the same ones for the worktree, each place with a state of its own', async () => {
        store.observe(FOLDER);
        store.observe(WORKTREE);
        await settle();
        await store.start(WORKTREE, 'buzz-api');

        const names = (key: ServerPlaceKey) => store.of(key).rows.map(({ server }) => [server.name, server.status]);

        expect(names(WORKTREE)).toEqual([
            ['buzz-api', 'starting'],
            ['buzz-web', 'stopped'],
        ]);
        expect(names(FOLDER)).toEqual([
            ['buzz-api', 'stopped'],
            ['buzz-web', 'stopped'],
        ]);
    });

    it('gives a row what can be done with the server now, by its status', async () => {
        const daemon = new FixtureTransport({
            data: withFixtureWorkspace(createFixtureData()),
            servers: { states: ['running', 'external'] },
        });
        const own = new ServersStore(daemon, () => false);

        own.observe(FOLDER);
        await settle();

        const [api, web] = own.of(FOLDER).rows;

        expect(api).toMatchObject({ canStart: false, canStop: true, canOpen: true, canShowOutput: true });
        expect(web).toMatchObject({ canStart: false, canStop: false, canOpen: true, canShowOutput: false });
        own.dispose();
    });

    it('keys each row by its file, its name and its place in the list, so an invalid entry that repeats a name has a row of its own and none of the pending state of the first', async () => {
        const row = (status: ServerInfo['status'], problem: string | null): ServerInfo => ({
            name: 'web',
            command: 'bun dev',
            cwd: '',
            port: 3000,
            url: 'http://localhost:3000',
            file: '.clowdy/launch.json',
            status,
            problem,
            terminalId: null,
            changed: false,
        });
        const duplicated: ServerList = {
            servers: [row('stopped', null), row('invalid', 'The name is used twice in .clowdy/launch.json')],
            problems: [],
        };
        const stub = new ServersStore(
            {
                listServers: vi.fn().mockResolvedValue(duplicated),
                startServer: vi.fn().mockReturnValue(new Promise(() => undefined)),
                stopServer: vi.fn(),
            },
            () => false
        );

        stub.observe(FOLDER);
        await settle();
        void stub.start(FOLDER, 'web');

        const [first, second] = stub.of(FOLDER).rows;

        expect(new Set([first.key, second.key]).size).toBe(2);
        expect([first.pending, second.pending]).toEqual(['start', undefined]);
        expect([first.canStart, second.canStart]).toEqual([false, false]);
        stub.dispose();
    });

    it.each([
        ['the first file that has an entry', [{ file: '.claude/launch.json' }], [], '.claude/launch.json'],
        [
            '.clowdy/launch.json when both files have entries',
            [{ file: '.claude/launch.json' }, { file: '.clowdy/launch.json' }],
            [],
            '.clowdy/launch.json',
        ],
        [
            'a file that could not be read, since it exists',
            [],
            [{ file: '.claude/launch.json', problem: 'Not valid JSON' }],
            '.claude/launch.json',
        ],
        ['.clowdy/launch.json, the file Add server makes, when nothing is listed', [], [], '.clowdy/launch.json'],
    ])('names %s', async (_name, entries, problems, expected) => {
        const stub = new ServersStore(
            {
                listServers: vi.fn().mockResolvedValue({
                    servers: entries.map(({ file }, index) => ({
                        name: `s${index}`,
                        command: 'x',
                        cwd: '',
                        port: null,
                        url: null,
                        file,
                        status: 'stopped',
                        problem: null,
                        terminalId: null,
                        changed: false,
                    })),
                    problems,
                }),
                startServer: vi.fn(),
                stopServer: vi.fn(),
            },
            () => false
        );

        stub.observe(FOLDER);
        await settle();

        expect(stub.of(FOLDER).launchFile).toBe(expected);
        stub.dispose();
    });
});

describe('reading while a surface draws the place', () => {
    it('reads at once for the first observer and then every couple of seconds, once for any number of observers', async () => {
        const read = vi.spyOn(transport, 'listServers');

        const first = store.observe(FOLDER);
        const second = store.observe(FOLDER);

        await settle();
        expect(read).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(3);

        // One surface going leaves the other reading; the last one going ends the polls.
        first();
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(4);

        second();
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 5);
        expect(read).toHaveBeenCalledTimes(4);
    });

    it('reads nothing for a place nobody observes, and keeps what it last knew', async () => {
        const read = vi.spyOn(transport, 'listServers');

        store.of(FOLDER);
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 3);
        expect(read).not.toHaveBeenCalled();

        const release = store.observe(FOLDER);

        await settle();
        release();
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 3);

        expect(read).toHaveBeenCalledTimes(1);
        expect(store.of(FOLDER).rows).toHaveLength(2);
    });

    it('releases an observer once, however many times its release is called', async () => {
        const read = vi.spyOn(transport, 'listServers');

        const first = store.observe(FOLDER);

        store.observe(FOLDER);
        first();
        first();
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 2);

        expect(read.mock.calls.length).toBeGreaterThan(1);
    });

    it('reads nothing while the window is hidden, and reads at once when it comes back', async () => {
        const read = vi.spyOn(transport, 'listServers');

        store.observe(FOLDER);
        await settle();
        expect(read).toHaveBeenCalledTimes(1);

        setHidden(true);
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 4);
        expect(read).toHaveBeenCalledTimes(1);

        setHidden(false);
        await settle();
        expect(read).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(3);
    });

    it('does not read at all for a place that is first observed while the window is hidden, until it is shown', async () => {
        const read = vi.spyOn(transport, 'listServers');

        hidden = true;
        store.observe(FOLDER);
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 2);
        expect(read).not.toHaveBeenCalled();

        setHidden(false);
        await settle();
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('reads again at once after a start, and sees the server answer on its port at the next poll', async () => {
        const read = vi.spyOn(transport, 'listServers');

        store.observe(FOLDER);
        await settle();
        read.mockClear();

        await store.start(FOLDER, 'buzz-api');

        expect(read).toHaveBeenCalledTimes(1);
        expect(store.of(FOLDER).rows[0].server.status).toBe('starting');

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);

        expect(store.of(FOLDER).rows[0].server.status).toBe('running');

        await store.stop(FOLDER, 'buzz-api');

        expect(store.of(FOLDER).rows[0].server.status).toBe('stopped');
    });

    it('drops the answer of a read that was on its way when a start was asked, if it comes after the read that followed the start', async () => {
        const real = transport.listServers.bind(transport);
        let late: (() => void) | undefined;
        let reads = 0;

        vi.spyOn(transport, 'listServers').mockImplementation(async (projectId, place) => {
            const before = await real(projectId, place);

            // The first read is slow: it saw the servers as they were before the start.
            if (reads++ === 0) await new Promise<void>(resolve => (late = resolve));

            return before;
        });

        store.observe(FOLDER);
        await settle();

        const first = store.of(FOLDER);

        // The second read starts after the start, so it is the newer one.
        vi.spyOn(transport, 'listServers').mockImplementation(real);
        await store.start(FOLDER, 'buzz-api');

        expect(first.rows[0].server.status).toBe('starting');

        late?.();
        await settle();

        expect(first.rows[0].server.status).toBe('starting');
    });

    it('marks a server pending from the press until the read after it has ended, and not after a refusal', async () => {
        const external = new FixtureTransport({
            data: withFixtureWorkspace(createFixtureData()),
            servers: { states: ['external'] },
        });
        const own = new ServersStore(external, () => false);

        own.observe(FOLDER);
        await settle();

        const starting = own.start(FOLDER, 'buzz-web');

        expect(own.of(FOLDER).rows[1].pending).toBe('start');

        await starting;
        expect(own.of(FOLDER).rows[1].pending).toBeUndefined();

        const refused = own.start(FOLDER, 'buzz-api').catch((error: unknown) => error);

        expect(own.of(FOLDER).rows[0].pending).toBe('start');
        expect(await refused).toBeInstanceOf(TransportError);
        expect(own.of(FOLDER).rows[0].pending).toBeUndefined();
        own.dispose();
    });
});

describe('a read that fails', () => {
    it('keeps the last good list, marked stale with the reason, and clears the mark with the next good read', async () => {
        const read = vi.spyOn(transport, 'listServers');

        store.observe(FOLDER);
        await settle();
        read.mockRejectedValueOnce(new TransportError('The daemon is not answering', 503));
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);

        const servers = store.of(FOLDER);

        expect(servers.rows.map(({ server }) => server.name)).toEqual(['buzz-api', 'buzz-web']);
        expect(servers.stale).toBe(true);
        expect(servers.error).toBe('The daemon is not answering');

        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);

        expect(servers.stale).toBe(false);
        expect(servers.error).toBeUndefined();
    });

    it('has nothing to show for a place whose very first read failed, and says that it is settled', async () => {
        vi.spyOn(transport, 'listServers').mockRejectedValue(new TransportError('The worktree is not made yet', 503));

        store.observe(FOLDER);
        await settle();

        const servers = store.of(FOLDER);

        expect({
            rows: [...servers.rows],
            settled: servers.settled,
            stale: servers.stale,
            isEmpty: servers.isEmpty,
        }).toEqual({
            rows: [],
            settled: true,
            stale: true,
            isEmpty: false,
        });
    });
});

describe('a remote host', () => {
    it('reads nothing, starts nothing and stops nothing, however the place is observed', async () => {
        const remote = new ServersStore(transport, () => true);
        const read = vi.spyOn(transport, 'listServers');
        const start = vi.spyOn(transport, 'startServer');
        const stop = vi.spyOn(transport, 'stopServer');

        remote.observe(FOLDER);
        await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS * 3);

        await expect(remote.start(FOLDER, 'buzz-api')).rejects.toBeInstanceOf(TransportError);
        await expect(remote.stop(FOLDER, 'buzz-api')).rejects.toBeInstanceOf(TransportError);

        expect([read, start, stop].map(call => call.mock.calls.length)).toEqual([0, 0, 0]);
        expect(remote.of(FOLDER).rows).toEqual([]);
        remote.dispose();
    });
});
