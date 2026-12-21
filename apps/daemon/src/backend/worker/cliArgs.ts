import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

export const WORKER_CLI_USAGE =
    'Expected pair [--code <code>] [--url <url>] [--name <name>] [--ca <pem>] [--json], remote [--url <url>] [--name <name>] [--ca <pem>] [--json], memberships [--json], client-trust <backend> [request], leave <backend>, link <project> <backend> <space>, map-folder <backend> <space> <folder> <path>';

const KNOWN_FLAGS = new Set(['--ca', '--url', '--host', '--code', '--name', '--json', '--remote-access']);

export type WorkerCliCommand =
    | {
          command: 'pair-interactive';
          url: string;
          name?: string;
          caPath?: string;
          json: boolean;
      }
    | {
          command: 'pair-code';
          url: string;
          code: string;
          remoteAccess?: true;
          name?: string;
          caPath?: string;
          json: boolean;
      }
    | { command: 'memberships'; json: boolean }
    | { command: 'client-trust'; backendId: string; requestId?: string }
    | { command: 'leave'; backendId: string }
    | { command: 'link'; projectId: string; backendId: string; spaceId: string }
    | { command: 'map-folder'; backendId: string; spaceId: string; folderId: string; path: string };

function takeFlag(args: string[], flag: string): boolean {
    const index = args.indexOf(flag);
    if (index < 0) return false;
    args.splice(index, 1);
    return true;
}

function takeOption(args: string[], flags: readonly string[]): string | undefined {
    let found: string | undefined;
    for (let i = 0; i < args.length; ) {
        const arg = args[i]!;
        const matched = flags.find(flag => arg === flag || arg.startsWith(`${flag}=`));
        if (!matched) {
            i += 1;
            continue;
        }
        let value: string | undefined;
        if (arg === matched) {
            value = args[i + 1];
            if (!value || KNOWN_FLAGS.has(value.split('=')[0]!)) throw new Error(`${matched} needs a value`);
            args.splice(i, 2);
        } else {
            value = arg.slice(matched.length + 1);
            if (!value) throw new Error(`${matched} needs a value`);
            args.splice(i, 1);
        }
        if (found !== undefined) throw new Error(`${matched} passed more than once`);
        found = value;
    }
    return found;
}

function isUnknownFlag(arg: string): boolean {
    if (!arg.startsWith('-')) return false;
    // Server pairing codes are 22-char base64url strings (`randomBytes(16).toString('base64url')`) and can start with
    // `-` or `--` (no `=`). Reject short flags (`-h`, `--help`, `--already-paired`) and `--flag=val` options.
    if (arg.startsWith('--')) return arg.includes('=') || !/^--[A-Za-z0-9_-]{20,}$/.test(arg);
    return arg.includes('=') || !/^-[A-Za-z0-9_-]{21,}$/.test(arg);
}

/** Ensures a bare host like `cloud.clowdy.app` becomes `https://cloud.clowdy.app` and trims trailing slashes. */
export function normalizeCliBackendUrl(raw: string | undefined): string | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) throw new Error('Backend URL cannot be empty');
    return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Parses `apps/daemon/src/backend/worker/cli.ts` arguments with unified `pair` / `remote` handling. */
export function parseWorkerCliArgs(argv: readonly string[], defaultUrl = DEFAULT_CLOUD_BACKEND_URL): WorkerCliCommand {
    if (argv[0] === 'client-trust') {
        const [, backendId, requestId] = argv;
        if (!backendId || argv.length > 3 || argv.slice(1).some(arg => !arg || arg.startsWith('-'))) {
            throw new Error('Expected client-trust <backend> [request]');
        }
        return { command: 'client-trust', backendId, requestId };
    }

    const args = [...argv];
    const caPath = takeOption(args, ['--ca']);
    const urlOption = takeOption(args, ['--url', '--host']);
    const codeOption = takeOption(args, ['--code']);
    const nameOption = takeOption(args, ['--name']);
    const json = takeFlag(args, '--json');
    const [command, ...rest] = args;

    switch (command) {
        case 'pair':
        case 'remote': {
            const remoteAccess = takeFlag(rest, '--remote-access');
            const unknownFlag = rest.find(isUnknownFlag);
            if (unknownFlag) throw new Error(`${command}: unknown option ${unknownFlag}`);

            const remaining = [...rest];
            const positionalUrl =
                remaining[0] !== undefined && /^https?:\/\//i.test(remaining[0]) ? remaining.shift() : undefined;
            if (urlOption !== undefined && positionalUrl !== undefined)
                throw new Error(`${command}: pass the backend URL once`);

            const positionalCode = codeOption === undefined ? remaining.shift() : undefined;
            const positionalName = nameOption === undefined ? remaining.shift() : undefined;
            if (remaining.length > 0) throw new Error(`${command}: unexpected argument ${remaining[0]}`);

            const url = normalizeCliBackendUrl(urlOption ?? positionalUrl) ?? defaultUrl;
            const code = codeOption ?? positionalCode;
            const name = nameOption ?? positionalName;

            if (code !== undefined) {
                return { command: 'pair-code', url, code, name, caPath, json, ...(remoteAccess && { remoteAccess }) };
            }
            return { command: 'pair-interactive', url, name, caPath, json };
        }
        case 'memberships':
            return { command: 'memberships', json };
        case 'leave':
            return { command: 'leave', backendId: rest[0] ?? '' };
        case 'link':
            return { command: 'link', projectId: rest[0] ?? '', backendId: rest[1] ?? '', spaceId: rest[2] ?? '' };
        case 'map-folder':
            return {
                command: 'map-folder',
                backendId: rest[0] ?? '',
                spaceId: rest[1] ?? '',
                folderId: rest[2] ?? '',
                path: rest[3] ?? '',
            };
        default:
            throw new Error(WORKER_CLI_USAGE);
    }
}
