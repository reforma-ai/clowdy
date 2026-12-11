import { isEnrolledEnvironment } from './remote';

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

    const { id, name, host, user, port, identityFile, dataDir, transport } = value;

    if (typeof id !== 'string' || typeof name !== 'string' || typeof host !== 'string') return undefined;

    if (transport !== undefined && transport !== 'direct') return undefined;

    if (user !== undefined && typeof user !== 'string') return undefined;

    if (port !== undefined && typeof port !== 'number') return undefined;

    if (identityFile !== undefined && typeof identityFile !== 'string') return undefined;

    if (dataDir !== undefined && typeof dataDir !== 'string') return undefined;

    return {
        id,
        name,
        host,
        ...(transport === 'direct' && { transport }),
        ...(user !== undefined && { user }),
        ...(port !== undefined && { port }),
        ...(identityFile !== undefined && { identityFile }),
        ...(dataDir !== undefined && { dataDir }),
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
    if (!isObject(value) || !Array.isArray(value.environments)) return undefined;

    const environments = value.environments.map(parseEnvironment);
    const status = parseStatus(value.status);

    if (!status || environments.some(environment => environment === undefined)) return undefined;

    if (value.activeId !== null && typeof value.activeId !== 'string') return undefined;
    if (value.installingId !== undefined && typeof value.installingId !== 'string') return undefined;
    if (value.updatingId !== undefined && typeof value.updatingId !== 'string') return undefined;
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

    if (value.enrolled !== undefined && (!isEnrolledEnvironment(value.enrolled) || value.activeId !== null))
        return undefined;
    const enrolled = isEnrolledEnvironment(value.enrolled)
        ? {
              connectionId: value.enrolled.connectionId,
              backendId: value.enrolled.backendId,
              userId: value.enrolled.userId,
              machineId: value.enrolled.machineId,
          }
        : undefined;
    return {
        ...(enrolled && { enrolled }),
        environments: environments as RemoteEnvironment[],
        activeId: value.activeId,
        status,
        ...(value.installingId !== undefined && { installingId: value.installingId }),
        ...(value.updatingId !== undefined && { updatingId: value.updatingId }),
        ...(value.updateResult !== undefined && { updateResult: value.updateResult as RemoteState['updateResult'] }),
        ...(value.installations !== undefined && {
            installations: value.installations as RemoteState['installations'],
        }),
    };
}
