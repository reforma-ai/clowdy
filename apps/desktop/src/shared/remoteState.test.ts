import { describe, expect, test } from 'vitest';

import { parseRemoteState } from './remoteState';

const ENVIRONMENT = {
    id: 'env_aaaaaaaaaaaaaaaa',
    name: 'Build',
    host: 'build.example.com',
    user: 'clowdy',
    port: 2222,
};

describe('parseRemoteState', () => {
    test('keeps an installation in progress when a window reloads', () => {
        const state = {
            environments: [ENVIRONMENT],
            activeId: ENVIRONMENT.id,
            status: { state: 'failed', failure: 'no-daemon', message: '' },
            installingId: ENVIRONMENT.id,
        };
        expect(parseRemoteState(state)).toEqual(state);
        expect(parseRemoteState({ ...state, installingId: 5 })).toBeUndefined();
    });
    test('keeps installation outcomes and rejects an unknown outcome', () => {
        const state = { environments: [], activeId: null, status: { state: 'idle' }, installations: { op: 'failed' } };
        expect(parseRemoteState(state)).toEqual(state);
        expect(parseRemoteState({ ...state, installations: { op: 'other' } })).toBeUndefined();
    });
    test.each([
        { state: 'idle' },
        { state: 'connecting' },
        { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' },
        { state: 'connected', serverVersion: '1.2.3', protocol: 1 },
        { state: 'connected', serverVersion: '1.2.3', protocol: 1, notice: 'Restarted' },
        { state: 'reconnecting', since: 1, reason: 'Dropped' },
        { state: 'failed', failure: 'auth', message: 'Refused' },
    ])('takes the status %j as it is', status => {
        const state = { environments: [ENVIRONMENT], activeId: ENVIRONMENT.id, status };

        expect(parseRemoteState(state)).toEqual(state);
    });

    test('leaves out fields the contract does not have, so nothing extra reaches the page', () => {
        const parsed = parseRemoteState({
            environments: [{ ...ENVIRONMENT, token: 'secret' }],
            activeId: null,
            status: { state: 'idle', extra: true },
            token: 'secret',
        });

        expect(JSON.stringify(parsed)).not.toContain('secret');
        expect(parsed?.status).toEqual({ state: 'idle' });
    });

    test('preserves direct connection type while withholding the credential', () => {
        const environment = {
            id: 'env_aaaaaaaaaaaaaaaa',
            name: 'Server',
            host: '10.0.0.1',
            port: 49152,
            transport: 'direct',
        };
        const state = {
            environments: [{ ...environment, token: 'secret' }],
            activeId: null,
            status: { state: 'idle' },
        };

        expect(parseRemoteState(state)).toEqual({ ...state, environments: [environment] });
    });

    test.each([
        null,
        'x',
        {},
        { environments: [], activeId: null },
        { environments: [], activeId: null, status: { state: 'nope' } },
        { environments: [], activeId: null, status: { state: 'failed', failure: 'made-up', message: 'x' } },
        { environments: [], activeId: null, status: { state: 'connected', serverVersion: 1, protocol: 1 } },
        { environments: [{ id: 5 }], activeId: null, status: { state: 'idle' } },
        { environments: [ENVIRONMENT], activeId: 7, status: { state: 'idle' } },
    ])('refuses %j', value => {
        expect(parseRemoteState(value)).toBeUndefined();
    });
});

test('preserves validated enrolled identities without foreign fields', () => {
    const enrolled = { connectionId: 'local', backendId: 'backend', userId: 'user', machineId: 'machine' };
    const state = {
        environments: [],
        activeId: null,
        status: { state: 'idle' },
        enrolled: { ...enrolled, token: 'discard' },
    };
    expect(parseRemoteState(state)?.enrolled).toEqual(enrolled);
    expect(parseRemoteState({ ...state, activeId: 'env_one' })).toBeUndefined();
    expect(parseRemoteState({ ...state, enrolled: { ...enrolled, machineId: '../other' } })).toBeUndefined();
});
