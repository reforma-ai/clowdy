/**
 * Where the daemon keeps its data: `clowdy.db`, `daemon.json`, `daemon.lock`, `daemon.log`.
 *
 * Pure on purpose (no Node imports): the daemon and the desktop app both call it and must get the same folder,
 * so the app finds the daemon's `daemon.json` without asking the daemon.
 */
export interface DataDirInput {
    /** `process.platform`. */
    platform: string;
    /** The user's home folder. */
    home: string;
    env: Record<string, string | undefined>;
}

/** `CLOWDY_DATA_DIR` overrides everything; `CLOWDY_PROFILE=dev` gives a development run its own folder. */
export function daemonDataDir({ platform, home, env }: DataDirInput): string {
    if (env.CLOWDY_DATA_DIR) return env.CLOWDY_DATA_DIR;

    const dev = env.CLOWDY_PROFILE === 'dev';
    const base = trimTrailingSeparators(home);

    if (platform === 'darwin') {
        return [base, 'Library', 'Application Support', dev ? 'Clowdy Dev' : 'Clowdy', 'daemon'].join('/');
    }

    if (platform === 'win32') {
        const local = env.LOCALAPPDATA ? trimTrailingSeparators(env.LOCALAPPDATA) : `${base}\\AppData\\Local`;

        return [local, dev ? 'Clowdy Dev' : 'Clowdy', 'daemon'].join('\\');
    }

    return [base, '.local', 'share', dev ? 'clowdy-dev' : 'clowdy', 'daemon'].join('/');
}

/**
 * Where the local collaboration backend keeps its data (`backend.sqlite`, `endpoint.json`, `local-credentials.json`).
 * `CLOWDY_BACKEND_DATA_DIR` wins; otherwise a `CLOWDY_DATA_DIR` run gets `<dir>-backend`, and the default is a `backend`
 * folder beside the daemon's.
 */
export function backendDataDir(input: DataDirInput): string {
    const { env } = input;
    if (env.CLOWDY_BACKEND_DATA_DIR) return env.CLOWDY_BACKEND_DATA_DIR;
    if (env.CLOWDY_DATA_DIR) return `${trimTrailingSeparators(env.CLOWDY_DATA_DIR)}-backend`;

    const daemon = daemonDataDir(input);
    const separator = daemon.includes('\\') && !daemon.includes('/') ? '\\' : '/';

    return `${daemon.slice(0, daemon.lastIndexOf(separator))}${separator}backend`;
}

/**
 * Where Clowdy stores user-facing config files (`agents.json`, `skills.json`, `.mcp.json`).
 * Defaults to `~/.clowdy` (shared across dev and release builds, even when Electron pins the default
 * `daemonDataDir` via `CLOWDY_DATA_DIR`). Explicit custom `CLOWDY_DATA_DIR` isolates test/throwaway runs, and
 * `CLOWDY_CONFIG_DIR` overrides everything.
 */
export function userConfigDir({ platform, home, env }: DataDirInput): string {
    if (env.CLOWDY_CONFIG_DIR) return env.CLOWDY_CONFIG_DIR;
    if (env.CLOWDY_DATA_DIR && !isDefaultDaemonDataDir({ platform, home, env })) {
        return env.CLOWDY_DATA_DIR;
    }

    const base = trimTrailingSeparators(home);
    const separator = base.includes('\\') && !base.includes('/') ? '\\' : '/';

    return `${base}${separator}.clowdy`;
}

function isDefaultDaemonDataDir({ platform, home, env }: DataDirInput): boolean {
    const target = trimTrailingSeparators(env.CLOWDY_DATA_DIR ?? '');
    if (!target) return false;

    const baseEnv = { ...env, CLOWDY_DATA_DIR: undefined };
    const prod = daemonDataDir({ platform, home, env: { ...baseEnv, CLOWDY_PROFILE: undefined } });
    const dev = daemonDataDir({ platform, home, env: { ...baseEnv, CLOWDY_PROFILE: 'dev' } });

    return target === prod || target === dev;
}

function trimTrailingSeparators(folder: string): string {
    return folder.replace(/[\\/]+$/, '');
}

/** Longest relative path a client may name; the file system enforces its own segment limits. */
export const MAX_RELATIVE_PATH_LENGTH = 4096;

/**
 * Shared relative-path safety check for the relay and daemon: refuses NUL, leading or trailing `/`,
 * empty segments, `.` and `..`, Windows drive prefixes (`C:...`), and paths above `MAX_RELATIVE_PATH_LENGTH`.
 * Platform-specific rules (such as backslashes on Windows or in file-manager `normalizeFsPath`) are enforced by the daemon.
 */
export function isSafeRelativePath(value: string, { allowEmpty = false }: { allowEmpty?: boolean } = {}): boolean {
    if (value === '') return allowEmpty;
    if (
        value.length > MAX_RELATIVE_PATH_LENGTH ||
        value.includes('\0') ||
        value.startsWith('/') ||
        value.endsWith('/') ||
        /^[A-Za-z]:/.test(value)
    ) {
        return false;
    }
    return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}
