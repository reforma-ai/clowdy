/**
 * The Linux server package from the command line (`apps/daemon/server`, task CLO-295).
 *
 *   ./clowdy server build [linux-x64|linux-arm64] [--version <v>] [--out <dir>]
 *   ./clowdy server install <user@host> [--port <n>] [--identity <key>] [--ssh-option Key=value]... [--version <v>] [--tarball <file>] [--force]
 */
import path from 'node:path';

import { buildServerPackage } from '../apps/daemon/scripts/server-bundle';
import {
    installOnHost,
    parseDestination,
    parseIdentity,
    parseOption,
    parsePort,
    type RemoteHost,
} from '../apps/daemon/scripts/server-ssh';
import { hostTarget, isServerTarget, isValidVersion, SERVER_TARGETS } from '../apps/daemon/scripts/server-target';

const USAGE = `Usage: ./clowdy server build [${SERVER_TARGETS.join('|')}] [--version <v>] [--out <dir>]
       ./clowdy server install <user@host> [--port <n>] [--identity <key-file>] [--ssh-option Key=value]... [--version <v>] [--tarball <file>] [--force]

  build    Make the server package (a tarball and its .sha256) for a Linux architecture (default: this machine's)
  install  Build it for the host's architecture, copy it over ssh (key or agent login, no prompts), run its installer there`;

interface Parsed {
    positional: string[];
    flags: Map<string, string[]>;
}

/** `--name value` pairs and bare words; `--force` is the only flag without a value. */
function parse(args: readonly string[]): Parsed {
    const positional: string[] = [];
    const flags = new Map<string, string[]>();

    for (let index = 0; index < args.length; index++) {
        const arg = args[index] as string;

        if (!arg.startsWith('--')) {
            positional.push(arg);
        } else if (arg === '--force') {
            flags.set(arg, ['true']);
        } else {
            const value = args[++index];

            if (value === undefined) throw new Error(`${arg} needs a value`);

            flags.set(arg, [...(flags.get(arg) ?? []), value]);
        }
    }

    return { positional, flags };
}

function only(parsed: Parsed, names: readonly string[]): void {
    for (const name of parsed.flags.keys()) {
        if (!names.includes(name)) throw new Error(`Unknown option ${name}`);
    }
}

/** The version of a package that nobody named: the commit count of the branch, as the app bundle's is, and the time for a tree with changes so each build is its own release. */
async function defaultVersion(root: string): Promise<string> {
    const count = (await Bun.$`git rev-list --first-parent --count HEAD`.cwd(root).quiet().text()).trim();
    const dirty = (await Bun.$`git status --porcelain`.cwd(root).quiet().text()).trim() !== '';

    return dirty ? `${count}-dev.${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}` : count;
}

function versionOf(parsed: Parsed): string | undefined {
    const version = parsed.flags.get('--version')?.[0];

    if (version !== undefined && !isValidVersion(version)) throw new Error(`"${version}" is not a version`);

    return version;
}

export async function serverCommand(root: string, args: string[]): Promise<void> {
    try {
        const [sub, ...rest] = args;
        const parsed = parse(rest);
        const outdir = path.resolve(parsed.flags.get('--out')?.[0] ?? path.join(root, 'apps/daemon/dist/server'));

        if (sub === 'build') {
            only(parsed, ['--version', '--out']);

            const [name, ...extra] = parsed.positional;
            const target = name ?? hostTarget();

            if (extra.length > 0 || !isServerTarget(target)) throw new Error(USAGE);

            const built = await buildServerPackage(outdir, versionOf(parsed) ?? (await defaultVersion(root)), target);

            console.log(
                `Package:  ${built.tarball}\nChecksum: ${built.checksum}\nVersion:  ${built.version} (${built.target})`
            );

            return;
        }

        if (sub === 'install') {
            only(parsed, ['--port', '--identity', '--ssh-option', '--version', '--tarball', '--force', '--out']);

            const [destination, ...extra] = parsed.positional;

            if (!destination || extra.length > 0) throw new Error(USAGE);

            const port = parsed.flags.get('--port')?.[0];
            const identity = parsed.flags.get('--identity')?.[0];
            const tarball = parsed.flags.get('--tarball')?.[0];
            const remote: RemoteHost = {
                ...parseDestination(destination),
                port: port === undefined ? undefined : parsePort(port),
                identity: identity === undefined ? undefined : parseIdentity(identity),
                options: (parsed.flags.get('--ssh-option') ?? []).map(parseOption),
            };
            const version = versionOf(parsed) ?? (tarball === undefined ? await defaultVersion(root) : undefined);

            if (version === undefined) throw new Error('--tarball needs --version, the version of that package');

            process.exit(
                await installOnHost({
                    remote,
                    version,
                    tarball: tarball === undefined ? undefined : path.resolve(tarball),
                    force: parsed.flags.has('--force'),
                    outdir,
                })
            );
        }

        throw new Error(USAGE);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}
