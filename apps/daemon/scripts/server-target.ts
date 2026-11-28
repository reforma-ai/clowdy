/**
 * What names a Linux server package: the architecture it is built for, its version, and the files that follow from them. Pure, so the builder,
 * the `./clowdy server` command and the tests agree on them.
 */

export const SERVER_TARGETS = ['linux-x64', 'linux-arm64'] as const;

export type ServerTarget = (typeof SERVER_TARGETS)[number];

export function isServerTarget(value: string): value is ServerTarget {
    return (SERVER_TARGETS as readonly string[]).includes(value);
}

/** A version names a folder and a file on the host, so it is limited to what `clowdy-server` accepts: letters, digits, and `. _ + -`, not starting with a dot or a dash. */
export function isValidVersion(value: string): boolean {
    return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value);
}

/** The package for the machine that `uname -m` describes. */
export function targetForMachine(machine: string): ServerTarget {
    switch (machine.trim()) {
        case 'x86_64':
        case 'amd64':
            return 'linux-x64';
        case 'aarch64':
        case 'arm64':
            return 'linux-arm64';
        default:
            throw new Error(
                `No Clowdy server package for the architecture "${machine.trim()}": it is built for x86_64 and aarch64`
            );
    }
}

/** The package for the machine running this script, for a build with no target named. */
export function hostTarget(): ServerTarget {
    return targetForMachine(process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : process.arch);
}

export function arch(target: ServerTarget): 'x64' | 'arm64' {
    return target === 'linux-x64' ? 'x64' : 'arm64';
}

/** The folder the tarball unpacks into: `clowdy-server-<version>-linux-<arch>`. */
export function packageName(version: string, target: ServerTarget): string {
    return `clowdy-server-${version}-${target}`;
}

export function tarballName(version: string, target: ServerTarget): string {
    return `${packageName(version, target)}.tar.gz`;
}

/** The text of `<tarball>.sha256`, in the format `sha256sum -c` reads. */
export function checksumLine(sha256: string, tarball: string): string {
    return `${sha256}  ${tarball}\n`;
}
