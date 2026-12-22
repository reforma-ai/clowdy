/**
 * Linux distribution identifiers detected from `/etc/os-release` and carried across the protocol.
 */

export const KNOWN_LINUX_DISTROS = [
    'ubuntu',
    'debian',
    'fedora',
    'arch',
    'alpine',
    'centos',
    'redhat',
    'nixos',
    'manjaro',
    'linuxmint',
    'opensuse',
    'kali',
    'pop',
    'almalinux',
    'raspbian',
] as const;

export type KnownLinuxDistro = (typeof KNOWN_LINUX_DISTROS)[number];

const DISTRO_ID_PATTERN = /^[a-z0-9._-]{1,64}$/;

const DISTRO_ALIASES: Readonly<Record<string, KnownLinuxDistro>> = {
    ubuntu: 'ubuntu',
    debian: 'debian',
    fedora: 'fedora',
    arch: 'arch',
    archlinux: 'arch',
    archarm: 'arch',
    alpine: 'alpine',
    alpinelinux: 'alpine',
    centos: 'centos',
    redhat: 'redhat',
    rhel: 'redhat',
    'red-hat': 'redhat',
    redhatenterprise: 'redhat',
    nixos: 'nixos',
    manjaro: 'manjaro',
    'manjaro-arm': 'manjaro',
    linuxmint: 'linuxmint',
    'linux-mint': 'linuxmint',
    linux_mint: 'linuxmint',
    mint: 'linuxmint',
    opensuse: 'opensuse',
    'opensuse-leap': 'opensuse',
    'opensuse-tumbleweed': 'opensuse',
    'opensuse-microos': 'opensuse',
    'opensuse-slowroll': 'opensuse',
    sles: 'opensuse',
    suse: 'opensuse',
    kali: 'kali',
    kalilinux: 'kali',
    'kali-linux': 'kali',
    pop: 'pop',
    popos: 'pop',
    'pop-os': 'pop',
    pop_os: 'pop',
    almalinux: 'almalinux',
    alma: 'almalinux',
    raspbian: 'raspbian',
    raspberrypi: 'raspbian',
    'raspberry-pi': 'raspbian',
};

const DISTRO_PREFIXES: readonly (readonly [string, KnownLinuxDistro])[] = [
    ['opensuse', 'opensuse'],
    ['fedora', 'fedora'],
    ['centos', 'centos'],
    ['manjaro', 'manjaro'],
    ['ubuntu', 'ubuntu'],
    ['rhel', 'redhat'],
    ['almalinux', 'almalinux'],
    ['debian', 'debian'],
];

/** Validates and lowercases a distribution ID (`[a-z0-9._-]{1,64}`), returning `undefined` otherwise. */
export function sanitizeLinuxDistro(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    return DISTRO_ID_PATTERN.test(normalized) ? normalized : undefined;
}

/** Maps a distribution ID (or common alias/variant) to one of the known icon IDs, if recognized. */
export function canonicalizeLinuxDistro(value: string | undefined): KnownLinuxDistro | undefined {
    if (!value) return undefined;
    const normalized = value.trim().toLowerCase();
    if (!normalized) return undefined;
    const direct = DISTRO_ALIASES[normalized];
    if (direct) return direct;
    for (const [prefix, target] of DISTRO_PREFIXES) {
        if (normalized.startsWith(prefix)) return target;
    }
    return undefined;
}

function parseOsReleaseField(content: string, key: string): string | undefined {
    const prefix = `${key}=`;
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || !line.startsWith(prefix)) continue;
        const raw = line.slice(prefix.length).trim();
        const unquoted =
            raw.length >= 2 &&
            ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
                ? raw.slice(1, -1)
                : raw;
        const trimmed = unquoted.trim();
        if (trimmed) return trimmed;
    }
    return undefined;
}

/**
 * Extracts a sanitized Linux distribution ID from `/etc/os-release` content.
 * Normalizes known `ID` aliases first, falls back to the first recognized `ID_LIKE` entry,
 * and preserves any other sanitized `ID` (e.g. `gentoo`) so callers can still distinguish it.
 */
export function parseOsReleaseDistro(content: string): string | undefined {
    const rawId = parseOsReleaseField(content, 'ID');
    const canonicalFromId = canonicalizeLinuxDistro(rawId);
    if (canonicalFromId) return canonicalFromId;

    const rawLike = parseOsReleaseField(content, 'ID_LIKE');
    if (rawLike) {
        for (const token of rawLike.split(/\s+/)) {
            const canonicalFromLike = canonicalizeLinuxDistro(token);
            if (canonicalFromLike) return canonicalFromLike;
        }
    }

    return sanitizeLinuxDistro(rawId);
}
