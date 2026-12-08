import { describe, expect, it } from 'vitest';

import {
    SERVER_CAPTIONS,
    serverAddress,
    serverCaption,
    serverDirectory,
    serverDotTone,
    serverNote,
    serverStateLabel,
    serverType,
} from './serverRows';

import type { ServerInfo, ServerStatus } from '@clowdy/protocol';
import type { ServerPending } from './serversStore';

const STATUSES = [
    'stopped',
    'starting',
    'running',
    'external',
    'finished',
    'failed',
    'invalid',
] as const satisfies readonly ServerStatus[];

const serverOf = (status: ServerStatus, extra: Partial<ServerInfo> = {}): ServerInfo => ({
    name: 'dev',
    command: 'bun run dev',
    cwd: '',
    port: 3000,
    url: 'http://localhost:3000',
    file: '.clowdy/launch.json',
    status,
    problem: null,
    terminalId: null,
    kind: 'server',
    changed: false,
    ...extra,
});

const caption = (status: ServerStatus, extra: Partial<ServerInfo> = {}, pending?: ServerPending) =>
    serverCaption({ server: serverOf(status, extra), pending });

describe('the caption of a server row', () => {
    it.each([
        ['stopped', 'Not running'],
        ['starting', 'Starting'],
        ['running', 'Running'],
        ['external', 'Running outside Clowdy'],
        ['finished', 'Finished'],
        ['failed', 'Exited'],
        ['invalid', 'This entry can’t run'],
    ] as const)('says %s as “%s” when the daemon has nothing to add', (status, expected) => {
        expect(caption(status)).toBe(expected);
    });

    it.each(['starting', 'external', 'failed', 'invalid'] as const)(
        'puts the daemon’s own phrase in place of the plain state of a %s server',
        status => {
            expect(caption(status, { problem: 'Exited with code 1' })).toBe('Exited with code 1');
        }
    );

    it.each([
        ['stopped', 'http://localhost:6006', 'localhost:6006'],
        ['running', 'https://jira.example.com/boards/12', 'jira.example.com/boards/12'],
    ] as const)('says where a link that is %s leads, as its address is written', (status, url, expected) => {
        expect(caption(status, { kind: 'link', url, command: '' })).toBe(expected);
    });

    it('says why a link cannot be used, not where it leads', () => {
        expect(
            caption('invalid', { kind: 'link', url: 'http://localhost:6006', problem: 'The port of url is not port' })
        ).toBe('The port of url is not port');
    });

    it('says that a running server was edited after it started, on the same line', () => {
        expect(caption('running', { changed: true })).toBe('Running, edited since it started');
    });

    it('says that a start or a stop that is on its way is what the server is doing, whatever the list still says', () => {
        expect([caption('stopped', {}, 'start'), caption('running', { changed: true }, 'stop')]).toEqual([
            SERVER_CAPTIONS.starting,
            SERVER_CAPTIONS.stopping,
        ]);
    });

    it.each(STATUSES)(
        'keeps a %s server to one short line with no final period, so every row keeps its height',
        status => {
            const lines = [
                caption(status),
                caption(status, { changed: true }),
                caption(status, { problem: 'Port 3000 is in use by dev in another folder' }),
                caption(status, {}, 'start'),
                caption(status, {}, 'stop'),
            ];

            expect(lines.filter(line => line === '' || line.includes('\n') || line.endsWith('.'))).toEqual([]);
        }
    );
});

const label = (status: ServerStatus, extra: Partial<ServerInfo> = {}, pending?: ServerPending) =>
    serverStateLabel({ server: serverOf(status, extra), pending });

describe('the state of a server in a word', () => {
    it.each([
        ['stopped', 'Not running'],
        ['starting', 'Starting'],
        ['running', 'Running'],
        ['external', 'External'],
        ['finished', 'Finished'],
        ['failed', 'Exited'],
        ['invalid', 'Invalid'],
    ] as const)('says %s as “%s”, whatever the daemon adds to it', (status, expected) => {
        expect(label(status, { problem: 'Exited with code 1', changed: true })).toBe(expected);
    });

    it('says that a start or a stop on its way is what the server is doing', () => {
        expect(label('stopped', {}, 'start')).toBe('Starting');
        expect(label('running', {}, 'stop')).toBe('Stopping');
    });

    it('is none for a link that works, which is not run, and Invalid for one that cannot be used', () => {
        expect(label('stopped', { kind: 'link', url: 'https://example.com', command: '' })).toBeUndefined();
        expect(label('invalid', { kind: 'link', url: 'https://example.com', command: '' })).toBe('Invalid');
    });
});

const note = (status: ServerStatus, extra: Partial<ServerInfo> = {}, pending?: ServerPending) =>
    serverNote({ server: serverOf(status, extra), pending });

describe('the note of a compact server row', () => {
    it.each(['stopped', 'starting', 'running'] as const)(
        'is none for a plain %s server: its dot and its buttons say it',
        status => {
            expect(note(status)).toBeUndefined();
        }
    );

    it.each([
        ['external', 'Running outside Clowdy'],
        ['failed', 'Exited'],
        ['invalid', 'This entry can’t run'],
    ] as const)('says a %s server is “%s”, which no dot and no button says', (status, expected) => {
        expect(note(status)).toBe(expected);
    });

    it('says why a server ended, cannot run or keeps starting silently', () => {
        expect([
            note('failed', { problem: 'Exited with code 1' }),
            note('invalid', { problem: 'PORT is not set in .env' }),
            note('starting', { problem: 'Nothing answers on port 3000 yet' }),
        ]).toEqual(['Exited with code 1', 'PORT is not set in .env', 'Nothing answers on port 3000 yet']);
    });

    it('says that a running server was edited since it started', () => {
        expect(note('running', { changed: true })).toBe('Running, edited since it started');
    });

    it('stays one line while a start or a stop is on its way, so the row does not grow and shrink', () => {
        expect([note('stopped', {}, 'start'), note('running', {}, 'stop'), note('failed', {}, 'start')]).toEqual([
            undefined,
            undefined,
            undefined,
        ]);
    });
});

describe('the address of a server row', () => {
    it.each([
        ['http://localhost:3000', 'localhost:3000'],
        ['http://localhost:3000/', 'localhost:3000'],
        ['https://app.localhost:8443/admin?x=1', 'app.localhost:8443/admin?x=1'],
        ['', undefined],
        [null, undefined],
    ])('writes %s as %s', (url, expected) => {
        expect(serverAddress({ url })).toBe(expected);
    });
});

describe('the dot before an address', () => {
    it.each([
        ['stopped', 'neutral'],
        ['starting', 'neutral'],
        ['running', 'success'],
        ['external', 'success'],
        ['finished', 'neutral'],
        ['failed', 'danger'],
        ['invalid', 'neutral'],
    ] as const)('is %s for a server that is %s', (status, tone) => {
        expect(serverDotTone(status)).toBe(tone);
    });
});

describe('the directory a server runs in', () => {
    it.each([
        ['/Users/me/app', '', '/Users/me/app'],
        ['/Users/me/app/', '', '/Users/me/app'],
        ['/Users/me/app', 'apps/api', '/Users/me/app/apps/api'],
        ['/Users/me/app', './apps/api/', '/Users/me/app/apps/api'],
        ['/Users/me/app', '.', '/Users/me/app'],
        ['C:\\Users\\me\\app', 'apps\\api', 'C:\\Users\\me\\app\\apps\\api'],
    ])('puts %s and %s together as %s', (folder, cwd, expected) => {
        expect(serverDirectory(folder, cwd)).toBe(expected);
    });
});

describe('serverType', () => {
    it('tells a link, a command and a server apart by what the entry names', () => {
        expect(serverType(serverOf('running', { kind: 'link', command: '' }))).toBe('link');
        expect(serverType(serverOf('stopped'))).toBe('server');
        expect(serverType(serverOf('stopped', { port: null, url: null }))).toBe('command');
        expect(serverType(serverOf('running', { port: null, url: null }))).toBe('command');
        expect(serverType(serverOf('finished', { port: null, url: null }))).toBe('command');
    });

    it('keeps the server for an entry that cannot run, which has no address to judge by', () => {
        expect(serverType(serverOf('invalid', { port: null, url: null }))).toBe('server');
    });
});
