import { describe, expect, test } from 'vitest';

import { daemonSource, type WindowDaemon, windowsMustReload } from './source';

const address = { url: 'http://127.0.0.1:51000', token: 'token-a' };

describe('which daemon a window is given', () => {
    test.each([
        ['no environment is active, whatever address there is', null, undefined, 'local'],
        ['no environment is active and a stale address is left', null, address, 'local'],
        ['an environment is active and its tunnel has an address', 'env_a', address, 'tunnel'],
        [
            'an environment is active and has no address yet: its first connection, a failure, a key to trust',
            'env_a',
            undefined,
            'none',
        ],
    ] as const)('when %s', (_why, activeId, tunnel, expected) => {
        expect(daemonSource(activeId, tunnel)).toBe(expected);
    });
});

describe('when windows must load again', () => {
    const local: WindowDaemon = { source: 'local' };
    const none: WindowDaemon = { source: 'none' };
    const tunnel: WindowDaemon = { source: 'tunnel', address };

    test.each([
        ['this machine to an environment without an address', local, none, true],
        ['this machine to a tunnel', local, tunnel, true],
        ['an environment without an address to its tunnel', none, tunnel, true],
        ['a tunnel to this machine', tunnel, local, true],
        ['no address back to this machine', none, local, true],
        ['a tunnel to an environment that failed', tunnel, none, true],
        [
            'a tunnel to another port',
            tunnel,
            { source: 'tunnel', address: { ...address, url: 'http://127.0.0.1:51001' } },
            true,
        ],
        ['a tunnel to another token', tunnel, { source: 'tunnel', address: { ...address, token: 'token-b' } }, true],
        ['the same tunnel', tunnel, { source: 'tunnel', address: { ...address } }, false],
        ['this machine to this machine', local, local, false],
        ['no address to no address (a connection that failed again)', none, none, false],
    ] as const)('%s: %s', (_why, before, after, expected) => {
        expect(windowsMustReload(before, after)).toBe(expected);
    });
});
