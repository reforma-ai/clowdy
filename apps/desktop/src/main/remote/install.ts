import { sha256 } from '../bundleManifest';
import { probeInstallTarget } from './installProbe';
import { downloadServerPackage, type PackageSource } from './packages';
import { baseArguments, classifySsh, type SshPaths, type SshRunner } from './ssh';
import { probeUpdateTarget } from './updateProbe';

import type { RemoteEnvironment } from '../../shared/remote';
import type { KnownHosts } from './trust';

// The hash comes from bytes already verified against the signed manifest in the main process.
export function installCommand(hash: string, mode: 'fresh' | 'update' = 'fresh'): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid server package hash');
    return `sh -c '
set -eu
umask 077
d=$(mktemp -d) || exit 1
trap "rm -rf -- \\\"$d\\\"" EXIT HUP INT TERM
command -v sha256sum >/dev/null 2>&1 || { printf "%s\\n" "sha256sum is required" >&2; exit 1; }
cat > "$d/archive.tar.gz" || exit 1
printf "%s  %s\\n" "$1" "$d/archive.tar.gz" | sha256sum -c - >/dev/null || exit 1
mkdir "$d/unpacked"
tar -xzf "$d/archive.tar.gz" -C "$d/unpacked" || exit 1
set -- "$d/unpacked"/*
[ "$#" -eq 1 ] && [ -f "$1/install.sh" ] || exit 1
"$1/install.sh" --${mode === 'fresh' ? 'fresh-only' : 'update-only'}
' sh ${hash}`;
}

export async function installServer(
    environment: RemoteEnvironment,
    runner: SshRunner,
    paths: SshPaths,
    known: KnownHosts,
    source: PackageSource,
    signal?: AbortSignal,
    mode: 'fresh' | 'update' = 'fresh'
): Promise<void> {
    let architecture;
    if (mode === 'fresh') architecture = await probeInstallTarget(environment, runner, paths, known, signal);
    else {
        const target = await probeUpdateTarget(environment, runner, paths, known, source.bundleVersion, signal);
        if (!target.available) throw new Error('The server is already up to date');
        architecture = target.architecture;
    }
    signal?.throwIfAborted();
    const bytes = source.buildLocalPackage
        ? await source.buildLocalPackage(architecture, signal)
        : await downloadServerPackage(source, architecture, signal);
    signal?.throwIfAborted();
    const result = await runner.run(
        'ssh',
        [...baseArguments(environment, paths), '-T', '--', environment.host, installCommand(sha256(bytes), mode)],
        {
            input: bytes,
            timeoutMs: 300_000,
            signal,
        }
    );
    signal?.throwIfAborted();
    if (result.code === 255 || result.error || result.timedOut) {
        throw new Error(classifySsh(result, environment.host, environment.user).message);
    }
    if (mode === 'update' && result.code === 3)
        throw new Error('Chats are active on the server. Wait for them to finish and try again');
    if (result.code === 6 && !result.truncated) {
        // Only surface the installer's known package names, never arbitrary remote shell output.
        const packages = result.stderr.match(
            /^clowdy-server: install required packages with: sudo apt-get update && sudo apt-get install((?: (?:ca-certificates|curl|git|openssh-client|libatomic1))+)\r?$/m
        )?.[1];
        if (packages)
            throw new Error(
                `Required Linux packages could not be installed. On the server, run sudo apt-get update && sudo apt-get install${packages}, then try again.`
            );
    }
    if (result.code !== 0 || result.timedOut || result.truncated) {
        throw new Error(
            mode === 'update'
                ? 'Server update was refused or failed. Check the server version, health and service, then try again'
                : 'Server installation failed or the package does not support safe first installation. Check the server and try again'
        );
    }
}
