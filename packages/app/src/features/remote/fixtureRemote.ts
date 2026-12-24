import { isValidRemoteHost, isValidRemotePort, isValidRemoteUser } from '../../bridge/remote';

import type {
    RemoteBridge,
    RemoteEnvironment,
    RemoteEnvironmentInput,
    RemoteFailure,
    RemoteState,
    RemoteStatus,
} from '../../bridge/remote';

/**
 * A remote bridge in memory, for `?fixtures&remote=<scenario>` in development and for the screenshot harness: the page that has no preload gets the Environments page, the
 * indicator and the banner to look at. The scenario names where the app starts:
 *
 * - `empty`: this computer, and no environment saved
 * - `list`: two environments saved, this computer in use
 * - `needs-trust`: connecting to the first one waits for the host key to be trusted
 * - `connected`: working on the first one; `&notice` adds the restart notice the main process sends when the server was restarted meanwhile
 * - `reconnecting`: the connection to the first one dropped two minutes ago
 * - `failed`: it failed; `&failure=<RemoteFailure>` says how (`unreachable` by default)
 *
 * Connect, disconnect, trust, save and remove then work on that state, so a flow can be tried by hand; `connect` ends as the scenario does. Nothing here leaves the page.
 */
export type FixtureRemoteScenario = 'empty' | 'list' | 'needs-trust' | 'connected' | 'reconnecting' | 'failed';

const SCENARIOS: readonly FixtureRemoteScenario[] = [
    'empty',
    'list',
    'needs-trust',
    'connected',
    'reconnecting',
    'failed',
];

const FAILURES: readonly RemoteFailure[] = [
    'ssh-missing',
    'unreachable',
    'host-key-changed',
    'auth',
    'no-daemon',
    'protocol-mismatch',
    'unknown',
];

export const FIXTURE_ENVIRONMENTS: readonly RemoteEnvironment[] = [
    { id: 'env_build', name: 'Build server', host: 'build.example.com', user: 'deploy', port: 22 },
    {
        id: 'env_lab',
        name: 'Home lab',
        host: '192.168.1.40',
        user: 'max',
        port: 2222,
        identityFile: '~/.ssh/homelab_ed25519',
    },
];

export const FIXTURE_FINGERPRINT = 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8';

const FAILURE_MESSAGES: Record<RemoteFailure, string> = {
    'ssh-missing': 'ssh: command not found',
    unreachable: 'ssh: connect to host build.example.com port 22: Operation timed out',
    'host-key-changed': 'Host key verification failed for build.example.com',
    auth: 'deploy@build.example.com: Permission denied (publickey)',
    'no-daemon': 'No daemon.json in ~/.local/share/clowdy/daemon',
    'protocol-mismatch': 'The server speaks protocol 3, this app speaks protocol 4',
    unknown: 'The connection closed unexpectedly',
};

const RESTART_NOTICE = 'The server was restarted while Clowdy was away, so the runs in progress were interrupted';

const RECONNECT_REASON =
    'The connection dropped. Work on the server keeps running, and a turn in progress was interrupted';

function scenarioOf(search: string): FixtureRemoteScenario | undefined {
    const value = new URLSearchParams(search).get('remote');

    return SCENARIOS.find(scenario => scenario === value);
}

function failureOf(search: string): RemoteFailure {
    const value = new URLSearchParams(search).get('failure');

    return FAILURES.find(failure => failure === value) ?? 'unreachable';
}

/** What the scenario's connection ends in, for the environment that was connected. */
function outcomeOf(
    scenario: FixtureRemoteScenario,
    failure: RemoteFailure,
    now: () => number,
    notice = false
): RemoteStatus {
    switch (scenario) {
        case 'needs-trust':
            return { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: FIXTURE_FINGERPRINT };
        case 'reconnecting':
            return { state: 'reconnecting', since: now() - 134_000, reason: RECONNECT_REASON };
        case 'failed':
            return { state: 'failed', failure, message: FAILURE_MESSAGES[failure] };
        default:
            return {
                state: 'connected',
                serverVersion: '0.1.0',
                protocol: 4,
                ...(notice && { notice: RESTART_NOTICE }),
            };
    }
}

export interface FixtureRemote {
    bridge: RemoteBridge;
    /** Replaces the state and tells the listeners: a scripted check moves the page to any status. */
    set: (state: RemoteState) => void;
}

/** The bridge for `search`'s scenario, or nothing when the page names none. */
export function fixtureRemote(search: string, now: () => number = Date.now): FixtureRemote | undefined {
    const scenario = scenarioOf(search);

    if (!scenario) return undefined;

    const failure = failureOf(search);
    const notice = new URLSearchParams(search).has('notice');
    const listeners = new Set<(state: RemoteState) => void>();
    const trusted = new Set<string>();
    let state: RemoteState = {
        environments: scenario === 'empty' ? [] : FIXTURE_ENVIRONMENTS.map(environment => ({ ...environment })),
        statuses: {},
    };

    if (scenario !== 'empty' && scenario !== 'list') {
        state = {
            ...state,
            statuses: { [FIXTURE_ENVIRONMENTS[0]!.id]: outcomeOf(scenario, failure, now, notice) },
        };
    }

    const set = (next: RemoteState) => {
        state = next;

        for (const listener of listeners) listener(state);
    };
    const find = (id: string) => state.environments.find(environment => environment.id === id);
    const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

    const bridge: RemoteBridge = {
        state: async () => state,
        save: async (input: RemoteEnvironmentInput) => {
            if (!isValidRemoteHost(input.host)) throw new Error('The host name is not valid');

            if (input.user !== undefined && !isValidRemoteUser(input.user))
                throw new Error('The user name is not valid');

            if (input.port !== undefined && !isValidRemotePort(input.port)) throw new Error('The port is not valid');

            const saved: RemoteEnvironment = {
                ...input,
                id: input.id ?? `env_${Math.random().toString(36).slice(2, 10)}`,
            };

            set({
                ...state,
                environments: find(saved.id)
                    ? state.environments.map(environment => (environment.id === saved.id ? saved : environment))
                    : [...state.environments, saved],
            });

            return saved;
        },
        remove: async id => {
            const nextStatuses = { ...state.statuses };
            delete nextStatuses[id];

            set({
                environments: state.environments.filter(environment => environment.id !== id),
                statuses: nextStatuses,
            });
        },
        connect: async id => {
            if (!find(id)) throw new Error('No such environment');

            set({ ...state, statuses: { ...state.statuses, [id]: { state: 'connecting' } } });
            await pause(500);

            // A host that was trusted in this session does not ask again.
            const outcome = outcomeOf(scenario, failure, now, notice);

            set({
                ...state,
                statuses: {
                    ...state.statuses,
                    [id]:
                        outcome.state === 'needs-trust' && trusted.has(id)
                            ? outcomeOf('connected', failure, now, notice)
                            : outcome,
                },
            });
        },
        disconnect: async id => {
            const nextStatuses = { ...state.statuses };
            delete nextStatuses[id];
            set({ ...state, statuses: nextStatuses });
        },
        install: async () => {
            throw new Error('Installation is unavailable in the preview');
        },
        checkUpdate: async () => ({ version: 1, available: false }),
        serverAutoUpdate: async () => null,
        update: async () => undefined,
        uninstall: async () => undefined,
        checkInstall: async () => {
            throw new Error('Installation is unavailable in the preview');
        },
        trust: async (id, fingerprint) => {
            const current = state.statuses[id];
            if (!current || current.state !== 'needs-trust' || current.fingerprint !== fingerprint) {
                throw new Error('That is not the fingerprint the server showed');
            }

            trusted.add(id);
            set({ ...state, statuses: { ...state.statuses, [id]: { state: 'connecting' } } });
            await pause(500);
            set({
                ...state,
                statuses: { ...state.statuses, [id]: outcomeOf('connected', failure, now, notice) },
            });
        },
        onChange: listener => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };

    return { bridge, set };
}
