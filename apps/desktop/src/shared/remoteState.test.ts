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
    test('keeps an installation in progress across state updates', () => {
        const state = {
            environments: [ENVIRONMENT],
            statuses: { [ENVIRONMENT.id]: { state: 'failed', failure: 'no-daemon', message: '' } },
            installingId: ENVIRONMENT.id,
        };
        expect(parseRemoteState(state)).toEqual(state);
        expect(parseRemoteState({ ...state, installingId: 5 })).toBeUndefined();
    });
    test('keeps installation outcomes and rejects an unknown outcome', () => {
        const state = { environments: [], statuses: {}, installations: { op: 'failed' } };
        expect(parseRemoteState(state)).toEqual(state);
        expect(parseRemoteState({ ...state, installations: { op: 'other' } })).toBeUndefined();
    });
    test('keeps Cloud bindings for SSH devices', () => {
        const environment = { ...ENVIRONMENT, remoteMachineIds: { backend_cloud: 'machine_build' } };
        const state = { environments: [environment], statuses: {} };
        expect(parseRemoteState(state)).toEqual(state);
    });
    test.each([
        { state: 'idle' },
        { state: 'connecting' },
        { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' },
        { state: 'connected', serverVersion: '1.2.3', protocol: 1 },
        { state: 'reconnecting', since: 1, reason: 'Dropped' },
        { state: 'failed', failure: 'auth', message: 'Refused' },
    ])('takes the status %j as it is', status => {
        const state = { environments: [ENVIRONMENT], statuses: { [ENVIRONMENT.id]: status } };

        expect(parseRemoteState(state)).toEqual(state);
    });

    test('leaves out fields the contract does not have, so nothing extra reaches the page', () => {
        const parsed = parseRemoteState({
            environments: [{ ...ENVIRONMENT, token: 'secret' }],
            statuses: {
                [ENVIRONMENT.id]: { state: 'connected', serverVersion: '1.2.3', protocol: 1, notice: 'Restarted' },
            },
            token: 'secret',
        });

        expect(JSON.stringify(parsed)).not.toContain('secret');
        expect(parsed?.statuses[ENVIRONMENT.id]).toEqual({ state: 'connected', serverVersion: '1.2.3', protocol: 1 });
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
            statuses: {},
        };

        expect(parseRemoteState(state)).toEqual({ ...state, environments: [environment] });
    });

    test.each([
        null,
        'x',
        {},
        { environments: [] },
        { environments: [], statuses: { env_a: { state: 'nope' } } },
        { environments: [], statuses: { env_a: { state: 'failed', failure: 'made-up', message: 'x' } } },
        { environments: [], statuses: { env_a: { state: 'connected', serverVersion: 1, protocol: 1 } } },
        { environments: [{ id: 5 }], statuses: {} },
        { environments: [{ ...ENVIRONMENT, remoteMachineIds: { backend_cloud: 5 } }], statuses: {} },
        { environments: [ENVIRONMENT], statuses: 'bad' },
    ])('refuses %j', value => {
        expect(parseRemoteState(value)).toBeUndefined();
    });
});
