import {
    BACKEND_CHANNELS,
    type BackendRemoteInput,
    type BackendRequest,
    type BackendSignInInput,
    type BackendsBridge,
} from '../../shared/backends';
import { cacheFilename, checkCacheValue } from './cache';
import { BackendInputError } from './service';
import { checkBackendSsh } from './ssh';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';

const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

function parseRemoteInput(value: unknown): BackendRemoteInput {
    const input = value as Record<string, unknown> | null;

    if (
        typeof input !== 'object' ||
        input === null ||
        Array.isArray(input) ||
        !isText(input.name, 200) ||
        !isText(input.url, 2048) ||
        !isText(input.token, 512) ||
        !(input.ca === undefined || input.ca === null || isText(input.ca, 64 * 1024))
    ) {
        throw new BackendInputError('Enter the backend details');
    }

    if (
        (input.id !== undefined && (!isText(input.id, 100) || !input.id.trim() || /[\0\r\n]/.test(input.id))) ||
        (input.fingerprint !== undefined &&
            (!isText(input.fingerprint, 51) || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(input.fingerprint))) ||
        (input.fingerprint !== undefined && input.ssh === undefined)
    ) {
        throw new BackendInputError('The connection is not valid');
    }

    let ssh: BackendRemoteInput['ssh'];
    if (input.ssh !== undefined) {
        if (typeof input.ssh !== 'object' || input.ssh === null || Array.isArray(input.ssh)) {
            throw new BackendInputError('Enter valid SSH host settings');
        }
        const target = input.ssh as Record<string, unknown>;
        if (
            Object.keys(target).some(key => !['host', 'user', 'port', 'identityFile'].includes(key)) ||
            (target.identityFile !== undefined && (!isText(target.identityFile, 4096) || !target.identityFile.trim()))
        ) {
            throw new BackendInputError('Enter valid SSH host settings');
        }
        try {
            ssh = checkBackendSsh(target as unknown as NonNullable<BackendRemoteInput['ssh']>);
            const url = new URL(input.url);
            if (
                url.protocol !== 'http:' ||
                url.hostname !== '127.0.0.1' ||
                url.pathname !== '/' ||
                url.search ||
                url.hash ||
                url.username ||
                url.password
            ) {
                throw new Error('Invalid SSH backend address');
            }
        } catch {
            throw new BackendInputError('Enter valid SSH backend settings');
        }
    }

    return {
        ...(input.id !== undefined && { id: input.id }),
        ...(ssh && { ssh }),
        ...(input.fingerprint !== undefined && { fingerprint: input.fingerprint }),
        name: input.name,
        url: input.url,
        token: input.token,
        ...(typeof input.ca === 'string' && { ca: input.ca }),
    };
}

function parseRequest(value: unknown): BackendRequest {
    const input = value as Record<string, unknown> | null;

    if (
        typeof input !== 'object' ||
        input === null ||
        !isText(input.connectionId, 100) ||
        !isText(input.method, 10) ||
        !isText(input.path, 2048)
    ) {
        throw new BackendInputError('The request is not valid');
    }

    return {
        connectionId: input.connectionId,
        method: input.method as BackendRequest['method'],
        path: input.path,
        ...(input.body !== undefined && { body: input.body }),
        ...(input.binary !== undefined && { binary: input.binary as BackendRequest['binary'] }),
    };
}

function parseSignIn(value: unknown): BackendSignInInput {
    const input = value as Record<string, unknown> | null;

    if (
        typeof input !== 'object' ||
        input === null ||
        Array.isArray(input) ||
        input.ssh !== undefined ||
        input.fingerprint !== undefined
    ) {
        throw new BackendInputError('Enter the backend details');
    }

    if (input.connectionId !== undefined) return { connectionId: parseId(input.connectionId) };

    if (
        !isText(input.name, 200) ||
        !isText(input.url, 2048) ||
        !(input.ca === undefined || input.ca === null || isText(input.ca, 64 * 1024))
    ) {
        throw new BackendInputError('Enter the backend details');
    }

    return { name: input.name, url: input.url, ...(typeof input.ca === 'string' && { ca: input.ca }) };
}

function parseId(value: unknown): string {
    if (!isText(value, 100)) throw new BackendInputError('The connection is not valid');

    return value;
}

/**
 * The page's side of the collaboration backends. Every call is from the app's own page only (`assertTrusted` throws for any
 * other sender), and each payload is checked here before the service sees it: the page names a connection by its id and
 * never carries an address or a credential after the one it adds.
 */
export function registerBackendsIpc(
    ipcMain: Pick<IpcMain, 'handle'>,
    assertTrusted: (event: IpcMainInvokeEvent) => void,
    service: BackendsBridge
): void {
    ipcMain.handle(BACKEND_CHANNELS.readCache, (event, key: unknown) => {
        assertTrusted(event);
        cacheFilename(key);
        if (!service.readCache) throw new BackendInputError('Cache storage is unavailable');
        return service.readCache(key as string);
    });
    ipcMain.handle(BACKEND_CHANNELS.writeCache, (event, key: unknown, value: unknown) => {
        assertTrusted(event);
        cacheFilename(key);
        checkCacheValue(value);
        if (!service.writeCache) throw new BackendInputError('Cache storage is unavailable');
        return service.writeCache(key as string, value);
    });
    ipcMain.handle(BACKEND_CHANNELS.openAdministration, (event, id: unknown, scope: unknown) => {
        assertTrusted(event);
        if (
            scope !== undefined &&
            (typeof scope !== 'object' ||
                scope === null ||
                !('organizationId' in scope) ||
                !isText(scope.organizationId, 100) ||
                ('spaceId' in scope && !isText(scope.spaceId, 100)))
        )
            throw new BackendInputError('The administration scope is not valid');
        return service.openAdministration(
            parseId(id),
            scope === undefined
                ? undefined
                : {
                      organizationId: (scope as { organizationId: string }).organizationId,
                      ...('spaceId' in scope ? { spaceId: (scope as { spaceId: string }).spaceId } : {}),
                  }
        );
    });
    ipcMain.handle(BACKEND_CHANNELS.list, event => {
        assertTrusted(event);

        return service.list();
    });
    ipcMain.handle(BACKEND_CHANNELS.addRemote, (event, input: unknown) => {
        assertTrusted(event);

        return service.addRemote(parseRemoteInput(input));
    });
    ipcMain.handle(BACKEND_CHANNELS.rename, (event, id: unknown, name: unknown) => {
        assertTrusted(event);

        if (!isText(name, 200)) throw new BackendInputError('Name the backend with 1 to 80 characters');

        return service.rename(parseId(id), name);
    });
    ipcMain.handle(BACKEND_CHANNELS.leave, (event, id: unknown) => {
        assertTrusted(event);

        return service.leave(parseId(id));
    });
    ipcMain.handle(BACKEND_CHANNELS.remove, (event, id: unknown) => {
        assertTrusted(event);

        return service.remove(parseId(id));
    });
    ipcMain.handle(BACKEND_CHANNELS.retry, (event, id: unknown) => {
        assertTrusted(event);

        return service.retry(parseId(id));
    });
    ipcMain.handle(BACKEND_CHANNELS.request, (event, request: unknown) => {
        assertTrusted(event);

        return service.request(parseRequest(request));
    });
    ipcMain.handle(BACKEND_CHANNELS.readBinary, (event, request: unknown) => {
        assertTrusted(event);
        if (!service.readBinary) throw new BackendInputError('Binary downloads are unavailable');

        const parsed = parseRequest(request);
        return service.readBinary({ connectionId: parsed.connectionId, method: parsed.method, path: parsed.path });
    });
    ipcMain.handle(BACKEND_CHANNELS.signIn, (event, input: unknown) => {
        assertTrusted(event);

        return service.signIn(parseSignIn(input));
    });
    ipcMain.handle(BACKEND_CHANNELS.cancelSignIn, event => {
        assertTrusted(event);

        return service.cancelSignIn();
    });
    ipcMain.handle(BACKEND_CHANNELS.pendingSignIn, event => {
        assertTrusted(event);

        return service.pendingSignIn();
    });
    ipcMain.handle(BACKEND_CHANNELS.signOut, (event, id: unknown) => {
        assertTrusted(event);

        return service.signOut(parseId(id));
    });
    ipcMain.handle(BACKEND_CHANNELS.ensureWorkspace, (event, input: unknown) => {
        assertTrusted(event);
        if (
            !service.ensureWorkspace ||
            typeof input !== 'object' ||
            input === null ||
            Array.isArray(input) ||
            !isText((input as Record<string, unknown>).connectionId, 100) ||
            !isText((input as Record<string, unknown>).machineId, 200)
        ) {
            throw new BackendInputError('Select a saved connection and a machine');
        }
        const { connectionId, machineId } = input as { connectionId: string; machineId: string };
        return service.ensureWorkspace({ connectionId, machineId });
    });
}
