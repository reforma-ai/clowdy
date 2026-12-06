import { describe, expect, it } from 'vitest';

import { SERVER_CAPTIONS, serverAddress, serverCaption, serverDotTone } from './serverRows';

import type { ServerInfo, ServerStatus } from '@clowdy/protocol';
import type { ServerPending } from './serversStore';

const STATUSES = [
    'stopped',
    'starting',
    'running',
    'external',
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
        ['failed', 'danger'],
        ['invalid', 'neutral'],
    ] as const)('is %s for a server that is %s', (status, tone) => {
        expect(serverDotTone(status)).toBe(tone);
    });
});
