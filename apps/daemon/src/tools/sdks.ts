import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { androidSdkDir } from './paths';

type Env = Record<string, string | undefined>;

/** An SDK that is found and read from its files: starting its own program to ask for a version is slow (`flutter`) or says nothing of the SDK (`adb`). */
export interface FoundSdk {
    root: string;
    version?: string;
}

function readText(file: string): string | undefined {
    try {
        return readFileSync(file, 'utf8');
    } catch {
        return undefined;
    }
}

function realPath(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
}

const hasPlatformTools = (root: string) =>
    ['adb', 'adb.exe'].some(name => existsSync(join(root, 'platform-tools', name)));

/** `platform-tools` alone, as Homebrew unpacks it, is no SDK: nothing can be built with it. */
const isWholeSdk = (root: string) =>
    hasPlatformTools(root) &&
    ['licenses', 'platforms', 'build-tools', 'cmdline-tools'].some(name => existsSync(join(root, name)));

/**
 * The Android SDK of the account: where `ANDROID_HOME` says, in the default folder of Android Studio, or around an `adb` or `sdkmanager` on the `PATH`.
 * Its version is that of the platform tools.
 */
export function findAndroidSdk(options: {
    home: string;
    platform: NodeJS.Platform;
    env: Env;
    programs: { adb: readonly string[]; sdkmanager: readonly string[] };
}): FoundSdk | undefined {
    const { home, platform, env, programs } = options;
    const roots = [
        env.ANDROID_HOME,
        env.ANDROID_SDK_ROOT,
        androidSdkDir(home, platform, {}),
        // <sdk>/platform-tools/adb and <sdk>/cmdline-tools/latest/bin/sdkmanager
        ...programs.adb.map(path => dirname(dirname(realPath(path)))),
        ...programs.sdkmanager.map(path => dirname(dirname(dirname(dirname(realPath(path)))))),
    ];
    const root = roots.find(candidate => candidate && isWholeSdk(candidate));
    if (!root) return undefined;

    const version = /^Pkg\.Revision\s*=\s*(\S+)/m.exec(
        readText(join(root, 'platform-tools', 'source.properties')) ?? ''
    )?.[1];

    return { root, ...(version && { version }) };
}

/** The Flutter SDK a `flutter` program belongs to, or `undefined` when the program is something else, such as a version manager's shim. */
export function flutterSdkOf(program: string): FoundSdk | undefined {
    const root = dirname(dirname(realPath(program)));
    if (!existsSync(join(root, 'packages', 'flutter'))) return undefined;

    let version: string | undefined;
    try {
        const cached: unknown = JSON.parse(readText(join(root, 'bin', 'cache', 'flutter.version.json')) ?? '{}');
        const known = (cached as { frameworkVersion?: unknown } | null)?.frameworkVersion;
        if (typeof known === 'string') version = known;
    } catch {
        // A file cut short by an interrupted run: the SDK is still there.
    }
    version ??= readText(join(root, 'version'))?.trim();

    return { root, ...(version && { version }) };
}
