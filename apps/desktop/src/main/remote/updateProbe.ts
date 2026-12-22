import { resolveHost } from './connection';
import { baseArguments, classifySsh, type SshPaths, type SshRunner } from './ssh';

import type { RemoteEnvironment } from '../../shared/remote';
import type { ServerArchitecture } from '../serverManifest';
import type { KnownHosts } from './trust';

const COMMAND = `sh -c '
set -eu
[ -n "\${HOME:-}" ] || exit 1
[ -z "\${CLOWDY_SERVER_DIR:-}\${CLOWDY_DATA_DIR:-}\${CLOWDY_SERVER_BIN_DIR:-}\${CLOWDY_SERVER_ENV_FILE:-}" ] || exit 1
[ "$(uname -s)" = Linux ] || exit 1
case $(uname -m) in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) exit 1;; esac
v=$(readlink "$HOME/.local/share/clowdy/server/current") || exit 1
v=\${v##*/}
printf "%s %s" "$arch" "$v"
'`;

export async function probeUpdateTarget(
    environment: RemoteEnvironment,
    runner: SshRunner,
    paths: SshPaths,
    known: KnownHosts,
    bundleVersion: number,
    signal?: AbortSignal
): Promise<{ architecture: ServerArchitecture; version: number; available: boolean }> {
    if (environment.dataDir) throw new Error('Automatic updates do not support a custom server data folder');
    const host = await resolveHost(runner, paths, environment, 25_000, signal);
    if (!(await known.has(host.name))) throw new Error('Verify the host fingerprint before updating');
    const result = await runner.run(
        'ssh',
        [...baseArguments(environment, paths), '-T', '--', environment.host, COMMAND],
        { timeoutMs: 25_000, signal }
    );
    signal?.throwIfAborted();
    if (result.code === 255 || result.error || result.timedOut)
        throw new Error(classifySsh(result, environment.host, environment.user).message);
    const match =
        !result.truncated &&
        result.code === 0 &&
        /^(x64|arm64) (0|[1-9][0-9]*)(?:-dev\.[A-Za-z0-9._-]+)?$/.exec(result.stdout);
    if (!match || !Number.isSafeInteger(Number(match[2])))
        throw new Error('Could not identify the installed server version. Check the server installation');
    const version = Number(match[2]);
    if (version > bundleVersion)
        throw new Error('The server is newer than this app. Update Clowdy before updating the server');
    return { architecture: match[1] as ServerArchitecture, version, available: version < bundleVersion };
}
