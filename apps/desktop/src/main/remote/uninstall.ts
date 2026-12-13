import { resolveHost } from './connection';
import { baseArguments, classifySsh, firstLine, type SshPaths, type SshRunner } from './ssh';

import type { RemoteEnvironment } from '../../shared/remote';
import type { KnownHosts } from './trust';

export function uninstallCommand(purge: boolean): string {
    const flags = purge ? '--yes --purge' : '--yes';

    return `sh -c '
set -eu
[ -n "\${HOME:-}" ] || exit 40
bin="$HOME/.local/bin/clowdy-server"
[ -x "$bin" ] || exit 41
exec "$bin" uninstall ${flags}
'`;
}

/** Stops and removes the Clowdy server service and binaries over SSH (`--purge` also deletes server data and settings). */
export async function uninstallServer(
    environment: RemoteEnvironment,
    runner: SshRunner,
    paths: SshPaths,
    known: KnownHosts,
    purge: boolean,
    signal?: AbortSignal
): Promise<void> {
    if (environment.transport === 'direct') throw new Error('Uninstall this server manually');

    const host = await resolveHost(runner, paths, environment, 25_000, signal);

    if (!(await known.has(host.name))) throw new Error('Verify the host fingerprint before uninstalling');

    const result = await runner.run(
        'ssh',
        [...baseArguments(environment, paths), '-T', '--', environment.host, uninstallCommand(purge)],
        {
            timeoutMs: 60_000,
            signal,
        }
    );

    signal?.throwIfAborted();

    if (result.code === 255 || result.error || result.timedOut) {
        throw new Error(classifySsh(result, environment.host, environment.user).message);
    }

    if (result.code === 0) return;

    if (result.code === 41) {
        throw new Error('Clowdy server is not installed on this host');
    }

    if (result.code === 40) {
        throw new Error('Could not locate the server installation on this host');
    }

    const detail = firstLine(result.stderr);

    throw new Error(detail || 'Could not uninstall the Clowdy server. Check SSH access and server status');
}
