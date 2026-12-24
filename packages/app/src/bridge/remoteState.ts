import type { RemoteEnvironment, RemoteFailure, RemoteState, RemoteStatus } from './remote';

const FAILURES: readonly string[] = [
    'ssh-missing',
    'unreachable',
    'host-key-changed',
    'auth',
    'no-daemon',
    'protocol-mismatch',
    'unknown',
];

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function parseEnvironment(value: unknown): RemoteEnvironment | undefined {
    if (!isObject(value)) return undefined;

    const { id, name, host, user, port, identityFile, dataDir, transport, remoteMachineIds } = value;

    if (typeof id !== 'string' || typeof name !== 'string' || typeof host !== 'string') return undefined;

    if (transport !== undefined && transport !== 'direct') return undefined;

    if (user !== undefined && typeof user !== 'string') return undefined;

    if (port !== undefined && typeof port !== 'number') return undefined;

    if (identityFile !== undefined && typeof identityFile !== 'string') return undefined;

    if (dataDir !== undefined && typeof dataDir !== 'string') return undefined;

    if (
        remoteMachineIds !== undefined &&
        (!isObject(remoteMachineIds) || Object.values(remoteMachineIds).some(id => typeof id !== 'string'))
    )
        return undefined;

    return {
        id,
        name,
        host,
        ...(transport === 'direct' && { transport }),
        ...(user !== undefined && { user }),
        ...(port !== undefined && { port }),
        ...(identityFile !== undefined && { identityFile }),
        ...(dataDir !== undefined && { dataDir }),
        ...(remoteMachineIds !== undefined && { remoteMachineIds: remoteMachineIds as Record<string, string> }),
    };
}

function parseStatus(value: unknown): RemoteStatus | undefined {
    if (!isObject(value)) return undefined;

    switch (value.state) {
        case 'idle':
        case 'connecting':
            return { state: value.state };
        case 'needs-trust':
            return typeof value.keyType === 'string' && typeof value.fingerprint === 'string'
                ? { state: 'needs-trust', keyType: value.keyType, fingerprint: value.fingerprint }
                : undefined;
        case 'connected':
            return typeof value.serverVersion === 'string' && typeof value.protocol === 'number'
                ? {
                      state: 'connected',
                      serverVersion: value.serverVersion,
                      protocol: value.protocol,
                      ...(typeof value.notice === 'string' && { notice: value.notice }),
                  }
                : undefined;
        case 'reconnecting':
            return typeof value.since === 'number' && typeof value.reason === 'string'
                ? { state: 'reconnecting', since: value.since, reason: value.reason }
                : undefined;
        case 'failed':
            return typeof value.failure === 'string' &&
                FAILURES.includes(value.failure) &&
                typeof value.message === 'string'
                ? { state: 'failed', failure: value.failure as RemoteFailure, message: value.message }
                : undefined;
        default:
            return undefined;
    }
}

/** The state from what the main process sent, or `undefined` when it is not one: the preload passes on nothing else. */
export function parseRemoteState(value: unknown): RemoteState | undefined {
    if (!isObject(value) || !Array.isArray(value.environments) || !isObject(value.statuses)) return undefined;

    const environments = value.environments.map(parseEnvironment);

    if (environments.some(environment => environment === undefined)) return undefined;

    const statuses: Record<string, RemoteStatus> = {};
    for (const [id, rawStatus] of Object.entries(value.statuses)) {
        const parsed = parseStatus(rawStatus);
        if (!parsed) return undefined;
        statuses[id] = parsed;
    }

    if (value.installingId !== undefined && typeof value.installingId !== 'string') return undefined;
    if (value.updatingId !== undefined && typeof value.updatingId !== 'string') return undefined;
    if (value.uninstallingId !== undefined && typeof value.uninstallingId !== 'string') return undefined;
    if (
        value.updateResult !== undefined &&
        (!isObject(value.updateResult) ||
            typeof value.updateResult.id !== 'string' ||
            typeof value.updateResult.message !== 'string' ||
            typeof value.updateResult.failed !== 'boolean')
    )
        return undefined;
    if (
        value.installations !== undefined &&
        (!isObject(value.installations) ||
            Object.values(value.installations).some(
                outcome => outcome !== 'pending' && outcome !== 'failed' && outcome !== 'succeeded'
            ))
    )
        return undefined;

    return {
        environments: environments as RemoteEnvironment[],
        statuses,
        ...(value.installingId !== undefined && { installingId: value.installingId }),
        ...(value.updatingId !== undefined && { updatingId: value.updatingId }),
        ...(value.uninstallingId !== undefined && { uninstallingId: value.uninstallingId }),
        ...(value.updateResult !== undefined && { updateResult: value.updateResult as RemoteState['updateResult'] }),
        ...(value.installations !== undefined && {
            installations: value.installations as RemoteState['installations'],
        }),
    };
}
