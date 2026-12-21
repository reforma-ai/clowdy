import { isIP } from 'node:net';
import path from 'node:path';
import { sanitizeLinuxDistro } from '@clowdy/protocol';

import {
    isValidRemoteHost,
    isValidRemotePort,
    isValidRemoteUser,
    type RemoteEnvironment,
    type RemoteEnvironmentInput,
} from '../../shared/remote';

/** The input is not an environment the app accepts; `message` is what the person reads. */
export class RemoteInputError extends Error {}

const ID_PATTERN = /^env_[a-z0-9]{8,64}$/;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;
const MAX_NAME = 80;
const MAX_PATH = 4096;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
const CONTROL = /[\u0000-\u001f\u007f]/;

export function isRemoteId(value: unknown): value is string {
    return typeof value === 'string' && ID_PATTERN.test(value);
}

export function parseRemoteId(value: unknown): string {
    if (!isRemoteId(value)) throw new RemoteInputError('That is not an environment');

    return value;
}

/** The fingerprint `ssh-keygen -l` prints for a SHA-256 key: what the person confirms. */
export function parseFingerprint(value: unknown): string {
    if (typeof value !== 'string' || !FINGERPRINT_PATTERN.test(value)) {
        throw new RemoteInputError('That is not a host key fingerprint');
    }

    return value;
}

function optionalString(value: unknown, label: string): string | undefined {
    if (value === undefined || value === null) return undefined;

    if (typeof value !== 'string') throw new RemoteInputError(`${label} must be text`);

    const trimmed = value.trim();

    return trimmed === '' ? undefined : trimmed;
}

function checkPath(value: string, label: string): void {
    if (value.length > MAX_PATH) throw new RemoteInputError(`${label} is too long`);

    if (CONTROL.test(value)) throw new RemoteInputError(`${label} has a line break or another control character`);
}

export interface ValidateOptions {
    platform?: NodeJS.Platform;
    /** For a leading `~/` in the identity file, which the app expands itself (the file is on this computer). */
    home?: string;
}

/**
 * What a saved environment may hold. Nothing is trusted that reaches `ssh`: the host, the user and the port by the shared
 * checks, the identity file as an absolute path of this computer, the data folder as an absolute path of the host, both free
 * of control characters. Fields the contract does not have are dropped, so no secret can be smuggled into the file.
 */
export function parseEnvironmentInput(
    value: unknown,
    { platform = process.platform, home }: ValidateOptions = {}
): RemoteEnvironmentInput {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new RemoteInputError('That is not an environment');
    }

    const raw = value as Record<string, unknown>;
    if (raw.transport !== undefined && raw.transport !== 'direct')
        throw new RemoteInputError('Invalid connection type');
    const direct = raw.transport === 'direct';
    const host = optionalString(raw.host, 'The host');

    if (host === undefined || !isValidRemoteHost(host)) {
        throw new RemoteInputError('The host must be a name or an address, without spaces or a leading dash');
    }

    if (raw.secretBound !== undefined && (raw.secretBound !== true || !direct))
        throw new RemoteInputError('Invalid credential binding');
    const pinnedAddress = optionalString(raw.pinnedAddress, 'The server address');
    if (pinnedAddress && (!direct || !isIP(pinnedAddress))) throw new RemoteInputError('Invalid server address');
    const user = optionalString(raw.user, 'The user');

    if (user !== undefined && !isValidRemoteUser(user)) throw new RemoteInputError('That is not a valid user name');

    let port: number | undefined;

    if (raw.port !== undefined && raw.port !== null) {
        if (typeof raw.port !== 'number' || !isValidRemotePort(raw.port)) {
            throw new RemoteInputError('The port must be a number from 1 to 65535');
        }

        port = raw.port;
    }

    if (direct && port === undefined) throw new RemoteInputError('Enter a port from 1 to 65535');
    if (direct && (raw.user || raw.identityFile || raw.dataDir))
        throw new RemoteInputError('Direct connections cannot use SSH settings');

    let identityFile = optionalString(raw.identityFile, 'The identity file');

    if (identityFile !== undefined) {
        if (home && (identityFile === '~' || identityFile.startsWith('~/'))) {
            // `path.join` follows this computer. On Windows it turns `/Users/me` + `/.ssh/id` into
            // `\Users\me\.ssh\id`, which is not an absolute posix path. Join with the environment's platform,
            // and drop `~/` so the rest is a relative segment (`~/.ssh/id` -> `.ssh/id`).
            const paths = platform === 'win32' ? path.win32 : path.posix;
            const rest = identityFile.slice(2);

            identityFile = rest === '' ? home : paths.join(home, rest);
        }

        checkPath(identityFile, 'The identity file');

        // Windows opens `\\server\share\key` by logging in to that server with the person's credentials: a key is a file of this computer.
        if (platform === 'win32' && /^[\\/]{2}/.test(identityFile)) {
            throw new RemoteInputError('The identity file must be on this computer, not on a network share');
        }

        const absolute =
            platform === 'win32' ? path.win32.isAbsolute(identityFile) : path.posix.isAbsolute(identityFile);

        if (!absolute) throw new RemoteInputError('The identity file must be an absolute path');
    }

    const dataDir = optionalString(raw.dataDir, 'The data folder');

    if (dataDir !== undefined) {
        checkPath(dataDir, 'The data folder');

        // The host is Linux: a path there starts with a slash.
        if (!dataDir.startsWith('/'))
            throw new RemoteInputError('The data folder must be an absolute path on the host');
    }

    const name = optionalString(raw.name, 'The name') ?? host;

    if (name.length > MAX_NAME || CONTROL.test(name)) {
        throw new RemoteInputError(`The name must be one line of up to ${MAX_NAME} characters`);
    }

    const id = raw.id === undefined ? undefined : parseRemoteId(raw.id);

    if (raw.autoConnect !== undefined && typeof raw.autoConnect !== 'boolean') {
        throw new RemoteInputError('Invalid auto-connect setting');
    }

    let remoteMachineIds: Record<string, string> | undefined;
    if (raw.remoteMachineIds !== undefined) {
        if (
            typeof raw.remoteMachineIds !== 'object' ||
            raw.remoteMachineIds === null ||
            Array.isArray(raw.remoteMachineIds)
        ) {
            throw new RemoteInputError('Invalid remote machine mappings');
        }
        const entries: [string, string][] = [];
        for (const [k, v] of Object.entries(raw.remoteMachineIds as Record<string, unknown>)) {
            if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(k) || !/^[A-Za-z0-9_-]{1,200}$/.test(v)) {
                throw new RemoteInputError('Invalid remote machine mappings');
            }
            entries.push([k, v]);
        }
        if (entries.length > 0) remoteMachineIds = Object.fromEntries(entries);
    }

    let distro: string | undefined;
    if (raw.distro !== undefined && raw.distro !== null) {
        if (typeof raw.distro !== 'string') throw new RemoteInputError('Invalid Linux distribution');
        const trimmed = raw.distro.trim();
        if (trimmed !== '') {
            const sanitized = sanitizeLinuxDistro(trimmed);
            if (!sanitized) throw new RemoteInputError('Invalid Linux distribution');
            distro = sanitized;
        }
    }

    return {
        ...(id !== undefined && { id }),
        name,
        host,
        ...(direct && { transport: 'direct' as const }),
        ...(pinnedAddress && { pinnedAddress }),
        ...(raw.secretBound === true && { secretBound: true }),
        ...(user !== undefined && { user }),
        ...(port !== undefined && { port }),
        ...(identityFile !== undefined && { identityFile }),
        ...(dataDir !== undefined && { dataDir }),
        ...(!direct && raw.autoConnect === false && { autoConnect: false }),
        ...(remoteMachineIds !== undefined && { remoteMachineIds }),
        ...(distro !== undefined && { distro }),
    };
}

/** The part of an environment that decides how it connects: a change to it ends a connection that is up. */
export function connectionKey({ host, user, port, identityFile, dataDir, transport }: RemoteEnvironment): string {
    return JSON.stringify([transport ?? null, host, user ?? null, port ?? null, identityFile ?? null, dataDir ?? null]);
}
