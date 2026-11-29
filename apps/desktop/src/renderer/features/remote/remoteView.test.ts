import { describe, expect, it } from 'vitest';

import {
    addressOf,
    failureAdvice,
    fingerprintCommand,
    hostKeyFile,
    installCommandOf,
    loginOf,
    STATUS_COMMAND,
    setupTargetOf,
    statusView,
    thisComputerName,
    unreachableTextOf,
} from './remoteView';

import type { RemoteEnvironment, RemoteFailure, RemoteStatus } from '../../../shared/remote';

const environment: RemoteEnvironment = { id: 'env_1', name: 'Build server', host: 'build.example.com', user: 'deploy' };

describe('thisComputerName', () => {
    it('names the Mac on macOS and the computer elsewhere', () => {
        expect(thisComputerName('darwin')).toBe('This Mac');
        expect(thisComputerName('win32')).toBe('This computer');
        expect(thisComputerName('linux')).toBe('This computer');
        expect(thisComputerName(undefined)).toBe('This Mac');
    });
});

describe('addressOf', () => {
    it('writes user, host and port as ssh takes them, with the default port said', () => {
        expect(addressOf(environment)).toBe('deploy@build.example.com:22');
        expect(addressOf({ host: 'lab', port: 2222 })).toBe('lab:2222');
    });

    it('puts an IPv6 address in brackets', () => {
        expect(addressOf({ host: '::1', user: 'max', port: 22 })).toBe('max@[::1]:22');
    });
});

describe('loginOf', () => {
    it('is user@host without the port, or the host alone', () => {
        expect(loginOf(environment)).toBe('deploy@build.example.com');
        expect(loginOf({ host: 'lab' })).toBe('lab');
    });
});

describe('installCommandOf', () => {
    it('is the login alone for a host on the default port with the default key', () => {
        expect(installCommandOf(environment)).toBe('./clowdy server install deploy@build.example.com');
        expect(installCommandOf({ host: 'lab', port: 22 })).toBe('./clowdy server install lab');
    });

    it('adds the port and the identity file the environment connects with', () => {
        expect(
            installCommandOf({ host: '127.0.0.1', user: 'clowdy', port: 2722, identityFile: '/keys/id_ed25519' })
        ).toBe('./clowdy server install clowdy@127.0.0.1 --port 2722 --identity /keys/id_ed25519');
    });

    it('quotes an identity file path that has a space or a quote in it', () => {
        expect(installCommandOf({ host: 'lab', identityFile: '/my keys/id' })).toBe(
            "./clowdy server install lab --identity '/my keys/id'"
        );
        expect(installCommandOf({ host: 'lab', identityFile: "/it's/id" })).toBe(
            "./clowdy server install lab --identity '/it'\\''s/id'"
        );
    });
});

describe('setupTargetOf', () => {
    const lab: RemoteEnvironment = { id: 'env_2', name: 'Lab', host: 'lab', port: 2222 };
    const idle: RemoteStatus = { state: 'idle' };
    const connected: RemoteStatus = { state: 'connected', serverVersion: '0.1.0', protocol: 4 };
    const statuses = (byId: Record<string, RemoteStatus>) => (id: string) => byId[id] ?? idle;

    it('is the environment that waits for its server, or has one of another version', () => {
        const target = (status: RemoteStatus) =>
            setupTargetOf([environment, lab], statuses({ env_1: connected, env_2: status }));

        expect(target({ state: 'failed', failure: 'no-daemon', message: '' })).toBe(lab);
        expect(target({ state: 'failed', failure: 'protocol-mismatch', message: '' })).toBe(lab);
    });

    it('prefers a missing server to an environment that is only not connected', () => {
        const status = statuses({ env_2: { state: 'failed', failure: 'no-daemon', message: '' } });

        expect(setupTargetOf([environment, lab], status)).toBe(lab);
    });

    it('is the first environment that is not connected otherwise, and nothing when all are or there is none', () => {
        expect(setupTargetOf([environment, lab], statuses({ env_1: connected }))).toBe(lab);
        expect(setupTargetOf([environment, lab], statuses({}))).toBe(environment);
        expect(setupTargetOf([environment], statuses({ env_1: connected }))).toBeUndefined();
        expect(setupTargetOf([], statuses({}))).toBeUndefined();
    });
});

describe('unreachableTextOf', () => {
    it('says the connection is being made, with nothing to do but wait', () => {
        expect(unreachableTextOf(environment, { state: 'connecting' })).toEqual({
            title: 'Connecting to Build server',
            action: 'wait',
        });
    });

    it('asks to trust the host key of the server, on the Environments page', () => {
        const text = unreachableTextOf(environment, {
            state: 'needs-trust',
            keyType: 'ssh-ed25519',
            fingerprint: 'SHA256:x',
        });

        expect(text?.title).toBe('Trust the host key of Build server to connect');
        expect(text?.body).toContain('Open the environments');
        expect(text?.action).toBe('trust');
    });

    it('gives a failure its own words, the main process message and its next step, as the notices do', () => {
        const text = unreachableTextOf(environment, {
            state: 'failed',
            failure: 'no-daemon',
            message: 'no daemon.json',
        });

        expect(text).toMatchObject({
            title: 'No Clowdy server is running there',
            command: '~/.local/bin/clowdy-server status',
            detail: 'no daemon.json',
            action: 'retry',
        });
        expect(text?.body).toBe(failureAdvice('no-daemon', environment).body);
    });

    it('never offers to try a changed host key again', () => {
        expect(
            unreachableTextOf(environment, { state: 'failed', failure: 'host-key-changed', message: '' })
        ).toMatchObject({ title: "The server's identity changed", action: 'none', detail: undefined });
    });

    it('has nothing to add for a connection that is up, being brought back, or idle', () => {
        for (const status of [
            { state: 'connected', serverVersion: '0.1.0', protocol: 4 },
            { state: 'reconnecting', since: 1, reason: 'dropped' },
            { state: 'idle' },
        ] as const) {
            expect(unreachableTextOf(environment, status)).toBeUndefined();
        }
    });
});

describe('statusView', () => {
    const cases: Array<[RemoteStatus, string, string]> = [
        [{ state: 'idle' }, 'Not connected', 'neutral'],
        [{ state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: 'SHA256:x' }, 'Needs trust', 'warning'],
        [{ state: 'connecting' }, 'Connecting', 'accent'],
        [{ state: 'connected', serverVersion: '0.1.0', protocol: 4 }, 'Connected', 'success'],
        [{ state: 'reconnecting', since: 1, reason: 'dropped' }, 'Reconnecting', 'warning'],
        [{ state: 'failed', failure: 'auth', message: 'denied' }, 'Key refused', 'danger'],
    ];

    it.each(cases)('badges %j as %s', (status, label, tone) => {
        expect(statusView(status)).toEqual({ label, tone });
    });

    it('has a label of its own for every failure', () => {
        const failures: RemoteFailure[] = [
            'ssh-missing',
            'unreachable',
            'host-key-changed',
            'auth',
            'no-daemon',
            'protocol-mismatch',
            'unknown',
        ];
        const labels = failures.map(failure => statusView({ state: 'failed', failure, message: '' }).label);

        expect(new Set(labels).size).toBe(failures.length);
    });
});

describe('failureAdvice', () => {
    it('says the identity changed, that connecting is refused, and that removing and adding again is the way', () => {
        const advice = failureAdvice('host-key-changed', environment);

        expect(advice.title).toBe("The server's identity changed");
        expect(advice.body).toContain('refuses to connect');
        expect(advice.body).toContain('remove this environment and add it again');
        expect(advice.command).toBeUndefined();
    });

    it('says the app does not ask for passwords and points at ~/.ssh when the key is refused', () => {
        const { body } = failureAdvice('auth', environment);

        expect(body).toContain('~/.ssh');
        expect(body).toContain("doesn't ask for passwords");
    });

    it('gives the status command of the server when no daemon runs', () => {
        expect(failureAdvice('no-daemon', environment).command).toBe('~/.local/bin/clowdy-server status');
        expect(STATUS_COMMAND).toBe('~/.local/bin/clowdy-server status');
    });

    it('names the host and the install command with the login of the environment on a version mismatch', () => {
        const advice = failureAdvice('protocol-mismatch', environment);

        expect(advice.title).toContain('different versions');
        expect(advice.command).toBe('./clowdy server install deploy@build.example.com');
    });

    it('says what to do for every failure, and ends a one-sentence title without a period', () => {
        for (const failure of [
            'ssh-missing',
            'unreachable',
            'host-key-changed',
            'auth',
            'no-daemon',
            'protocol-mismatch',
            'unknown',
        ] as const) {
            const advice = failureAdvice(failure, environment);

            expect(advice.body.length).toBeGreaterThan(20);
            expect(advice.title.endsWith('.')).toBe(false);
            // Two sentences or more end with a period.
            expect(advice.body.endsWith('.')).toBe(true);
        }
    });
});

describe('host key file', () => {
    it('is the public key file of the type SSH reports', () => {
        expect(hostKeyFile('ssh-ed25519')).toBe('/etc/ssh/ssh_host_ed25519_key.pub');
        expect(hostKeyFile('ssh-rsa')).toBe('/etc/ssh/ssh_host_rsa_key.pub');
        expect(hostKeyFile('ecdsa-sha2-nistp256')).toBe('/etc/ssh/ssh_host_ecdsa_key.pub');
        expect(hostKeyFile('something-new')).toBe('/etc/ssh/ssh_host_ed25519_key.pub');
    });

    it('gives the command that prints the fingerprint on the server', () => {
        expect(fingerprintCommand('ssh-ed25519')).toBe('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
    });
});
