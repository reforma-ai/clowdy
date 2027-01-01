export type MobileReleasePlatform = 'android' | 'ios';

export const mobileWebReleaseInputs = [
    'apps/mobile/src',
    'apps/mobile/public',
    'apps/mobile/index.html',
    'apps/mobile/vite.config.ts',
    'apps/mobile/tsconfig.json',
    'apps/mobile/package.json',
    'bun.lock',
    'packages/app',
    'packages/components',
    'packages/styles',
    'packages/icons',
    'packages/i18n',
    'packages/lib',
    'packages/constants',
    'packages/protocol',
    'packages/file-manager',
];

/**
 * Package and lockfile changes must be filtered with mobileShellDependencyInputs: web dependency churn does not
 * require a native shell. The shell version and Capacitor/native plugin dependency graph do.
 */
export function mobileShellReleaseInputs(platform: MobileReleasePlatform): string[] {
    return [`apps/mobile/${platform}`, 'apps/mobile/capacitor.config.ts', 'apps/mobile/package.json', 'bun.lock'];
}

/** Native plugins include Capacitor packages and Cordova packages registered for Capacitor. */
export function mobileShellDependencyInputs(packageJson: string, lockfile: string): string {
    const pkg = JSON.parse(packageJson) as {
        version?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
    };
    const native = ([name]: [string, unknown]) =>
        name.startsWith('@capacitor/') || name.includes('capacitor') || name.startsWith('cordova-');
    const dependencies = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
        .filter(native)
        .sort();
    // Bun's JSONC lockfile permits trailing commas, but has no comments in generated output.
    const lock = JSON.parse(lockfile.replace(/,\s*([}\]])/g, '$1')) as { packages?: Record<string, unknown> };
    const packages = lock.packages ?? {};
    const selected = new Map<string, unknown>();
    const resolve = (name: string, parent: string): string => {
        let prefix = parent;
        while (prefix) {
            const nested = `${prefix}/${name}`;
            if (Object.hasOwn(packages, nested)) return nested;
            prefix = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
        }
        return name;
    };
    const visit = (name: string, parent = '') => {
        const key = resolve(name, parent);
        if (selected.has(key)) return;
        const value = packages[key];
        selected.set(key, value ?? null);
        if (Array.isArray(value)) {
            for (const metadata of value) {
                if (typeof metadata !== 'object' || metadata === null) continue;
                for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
                    const children = (metadata as Record<string, Record<string, unknown>>)[field];
                    for (const child of Object.keys(children ?? {})) visit(child, key);
                }
            }
        }
    };
    for (const [name] of dependencies) visit(name);
    return JSON.stringify({ version: pkg.version, dependencies, packages: [...selected].sort() });
}

/** Compatibility for the Stable planner until it consumes separate web and shell plans. */
export function mobileReleaseInputs(platform: MobileReleasePlatform): string[] {
    return [...new Set([...mobileWebReleaseInputs, ...mobileShellReleaseInputs(platform)])];
}
