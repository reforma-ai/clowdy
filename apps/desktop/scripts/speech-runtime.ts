/**
 * The speech recognizer a packaged app runs dictation on (`src/main/speech/`): Sherpa-ONNX's Node addon with the ONNX
 * Runtime beside it, one folder per target, `runtime/speech/<target>/` (`sherpa-onnx.node`, its libraries, `VERSION`).
 * electron-builder ships it as `Resources/speech`; a development run loads it from the checkout. The model is not here:
 * the person downloads it from the app.
 *
 * The files are the k2-fsa project's own npm packages `sherpa-onnx-<platform>-<arch>`, downloaded from the npm registry
 * and checked against the integrity pinned below; they are not a dependency in `package.json`, as Bun and ripgrep are not.
 * Only the platform package is used: main calls the addon itself, so the JavaScript wrapper `sherpa-onnx-node` and its
 * guesses about `node_modules` play no part.
 *
 * Raising the pinned version means new integrity strings here: `npm view sherpa-onnx-<platform>-<arch>@<version> dist.integrity`.
 *
 *   bun scripts/speech-runtime.ts [target...]    default: this machine's
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { DesktopTarget, RuntimeTarget } from './bun-runtime';

export const SPEECH_RUNTIME_VERSION = '2.0.3';

/** The npm package of each desktop target and its `dist.integrity` (sha512, base64). */
export const SPEECH_PACKAGES: Record<DesktopTarget, { name: string; integrity: string }> = {
    'darwin-arm64': {
        name: 'sherpa-onnx-darwin-arm64',
        integrity: 'sha512-PuPsSgMvzKYYBG+/CwEZbbtl4kmztravlpN8KmsQy2jWGJ3WjEJ1NkPzUNgEbrq/9s5xnyd20FFlWJXOIcAHoA==',
    },
    'darwin-x64': {
        name: 'sherpa-onnx-darwin-x64',
        integrity: 'sha512-ZFSsikOf0xrnvEl8Xj5Z8IpG0hqWGFDy3HwLFagwV1apftVgh/SVXbwQ+pIf0xFRBrAr+SaR3asvoCEc6DxOSg==',
    },
    'win32-x64': {
        name: 'sherpa-onnx-win-x64',
        integrity: 'sha512-UDPUCNmuhWWC0oNMphHjgdRE0M8bVbUFXk9AyyJUuOtubmxhQBLz2sd2v6RWIAXSDh/7GwPbImLqAWI51ITTNQ==',
    },
    'win32-arm64': {
        name: 'sherpa-onnx-win-arm64',
        integrity: 'sha512-oRBCmaF705o+LD9gMexG2yUcQRT619xD+HGKpuTTYyxM3BB/4GtNkt5rXrKT9Z9ZzFt8guKeAw29Xob3K6LMlg==',
    },
};

/** The file whose content names the version laid out, written last, so an interrupted layout is done again. */
export const SPEECH_VERSION_FILE = 'VERSION';

export function speechPackageUrl(target: DesktopTarget): string {
    const { name } = SPEECH_PACKAGES[target];

    return `https://registry.npmjs.org/${name}/-/${name}-${SPEECH_RUNTIME_VERSION}.tgz`;
}

/** Whether `bytes` match an npm `dist.integrity` string. */
export function matchesIntegrity(bytes: Uint8Array, integrity: string): boolean {
    const [algorithm, expected] = integrity.split('-', 2) as [string, string | undefined];

    if (algorithm !== 'sha512' || !expected) return false;

    return createHash('sha512').update(bytes).digest('base64') === expected;
}

function isDesktopTarget(target: RuntimeTarget): target is DesktopTarget {
    return target in SPEECH_PACKAGES;
}

async function laidOut(out: string): Promise<boolean> {
    const version = await readFile(path.join(out, SPEECH_VERSION_FILE), 'utf8').catch(() => undefined);

    return version?.trim() === SPEECH_RUNTIME_VERSION && (await Bun.file(path.join(out, 'sherpa-onnx.node')).exists());
}

/** Lays out `runtime/speech/<target>/` for each desktop target; what is laid out at the pinned version is left alone. */
export async function fetchSpeechRuntimes(targets: readonly RuntimeTarget[]): Promise<void> {
    // Here, not at the top: `import.meta.dir` is Bun's (`bun-runtime.ts` reads it when it loads), and the tests import
    // this file in Node.
    const { download } = await import('./bun-runtime');
    const desktopRoot = path.resolve(import.meta.dir, '..');
    const speechDir = path.join(desktopRoot, 'runtime', 'speech');
    const cacheDir = path.join(desktopRoot, 'runtime', '.cache');

    await mkdir(cacheDir, { recursive: true });

    for (const target of targets.filter(isDesktopTarget)) {
        const out = path.join(speechDir, target);

        if (await laidOut(out)) continue;

        const { name, integrity } = SPEECH_PACKAGES[target];
        // Named `.tar.gz`, which `withUnpacked` reads as a tarball.
        const archive = path.join(cacheDir, `${name}-${SPEECH_RUNTIME_VERSION}.tar.gz`);

        if (!matchesIntegrity(await download(speechPackageUrl(target), archive), integrity)) {
            await rm(archive, { force: true });
            throw new Error(`${name}@${SPEECH_RUNTIME_VERSION}: the download does not match its pinned integrity`);
        }

        await rm(out, { recursive: true, force: true });
        await mkdir(out, { recursive: true });
        await unpackPackage(archive, out);
        await writeFile(path.join(out, SPEECH_VERSION_FILE), `${SPEECH_RUNTIME_VERSION}\n`);
        console.log(`Speech runtime ${SPEECH_RUNTIME_VERSION} for ${target} is in ${out}`);
    }
}

/** An npm tarball holds one folder, `package/`; its files go straight into `out`, minus the npm manifest and the stub. */
async function unpackPackage(archive: string, out: string): Promise<void> {
    const { withUnpacked } = await import('./bun-runtime');

    await withUnpacked(archive, unpacked =>
        cp(path.join(unpacked, 'package'), out, {
            recursive: true,
            filter: source => !['package.json', 'index.js', 'README.md'].includes(path.basename(source)),
        })
    );
}

if (import.meta.main) {
    const { runtimeTargets } = await import('./bun-runtime');

    await fetchSpeechRuntimes(runtimeTargets(process.argv.slice(2)));
}
