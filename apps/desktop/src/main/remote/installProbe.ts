import { resolveHost } from './connection';
import { baseArguments, classifySsh, type SshPaths, type SshRunner } from './ssh';

import type { RemoteEnvironment } from '../../shared/remote';
import type { ServerArchitecture } from '../serverManifest';
import type { KnownHosts } from './trust';

// No supplied values are interpolated into the remote shell. Refuse custom locations: the installer must agree with the probe.
export const INSTALL_PROBE_COMMAND = `sh -c '
set -eu
[ -n "\${HOME:-}" ] || exit 40
[ -z "\${CLOWDY_SERVER_DIR:-}\${CLOWDY_DATA_DIR:-}\${CLOWDY_SERVER_BIN_DIR:-}\${CLOWDY_SERVER_ENV_FILE:-}" ] || exit 40
check_absent() {
    p=$1
    [ ! -e "$p" ] && [ ! -L "$p" ] || exit 41
    p=\${p%/*}
    while [ -n "$p" ]; do
        if [ -e "$p" ] || [ -L "$p" ]; then
            [ -d "$p" ] && [ -x "$p" ] && [ -r "$p" ] || exit 40
            break
        fi
        p=\${p%/*}
    done
}
# The installer creates its lock before it checks dependencies. Match its fresh-install check on retry.
server="$HOME/.local/share/clowdy/server"
if [ -e "$server" ] || [ -L "$server" ]; then
    [ -d "$server" ] && [ ! -L "$server" ] || exit 41
    [ -r "$server" ] && [ -x "$server" ] || exit 40
    for entry in "$server"/* "$server"/.[!.]* "$server"/..?*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        [ "$entry" = "$server/.lock" ] && [ -f "$entry" ] && [ ! -L "$entry" ] || exit 41
    done
else
    check_absent "$server"
fi
check_absent "$HOME/.local/share/clowdy/daemon"
check_absent "$HOME/.local/share/clowdy/daemon/daemon.json"
check_absent "$HOME/.local/bin/clowdy-server"
check_absent "$HOME/.config/clowdy/server.env"
check_absent "$HOME/.config/systemd/user/clowdy-daemon.service"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    state=$(systemctl --user show clowdy-daemon.service -p LoadState --value 2>/dev/null) || exit 40
    [ "$state" = not-found ] || exit 41
fi
[ "$(uname -s)" = Linux ] || exit 42
case $(uname -m) in x86_64) printf x64;; aarch64|arm64) printf arm64;; *) exit 42;; esac
'`;

/** SSH itself enforces the app's pinned host key. Any ambiguous probe result refuses installation. */
export async function probeInstallTarget(
    environment: RemoteEnvironment,
    runner: SshRunner,
    paths: SshPaths,
    known: KnownHosts,
    signal?: AbortSignal
): Promise<ServerArchitecture> {
    if (environment.dataDir) throw new Error('Automatic installation does not support a custom server data folder');
    const host = await resolveHost(runner, paths, environment, 25_000, signal);
    if (!(await known.has(host.name))) throw new Error('Verify the host fingerprint before installing');
    const result = await runner.run(
        'ssh',
        [...baseArguments(environment, paths), '-T', '--', environment.host, INSTALL_PROBE_COMMAND],
        {
            timeoutMs: 25_000,
            signal,
        }
    );
    if (result.code === 0 && !result.truncated && (result.stdout === 'x64' || result.stdout === 'arm64'))
        return result.stdout;
    if (result.code === 41)
        throw new Error('A server or its data already exists. Automatic installation is unavailable');
    if (result.code === 42) throw new Error('This server architecture or operating system is not supported');
    if (result.code === 40)
        throw new Error('Could not establish whether a server is installed. Check account access and server settings');
    throw new Error(classifySsh(result, environment.host, environment.user).message);
}
