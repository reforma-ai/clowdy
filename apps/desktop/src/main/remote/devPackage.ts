import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ServerArchitecture } from '../serverManifest';

const BUNDLE_SCRIPT = 'apps/daemon/scripts/server-bundle.ts';
const BUILD_TIMEOUT_MS = 300_000;

function runFile(
    file: string,
    args: readonly string[],
    options: { cwd: string; timeout: number; signal?: AbortSignal }
): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        execFile(file, [...args], { ...options, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
            if (error) {
                const detail = stderr.trim() || error.message;
                reject(new Error(detail));
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}

/**
 * Returns the numeric commit count for an unpackaged repository checkout (`server-bundle.ts` present), matching the
 * integer version expected by `probeUpdateTarget` and `clowdy-server upgrade`.
 */
export async function devCheckoutVersion(repoRoot: string, exec = runFile): Promise<number | undefined> {
    if (!existsSync(path.join(repoRoot, BUNDLE_SCRIPT))) return undefined;

    try {
        const { stdout } = await exec('git', ['rev-list', '--first-parent', '--count', 'HEAD'], {
            cwd: repoRoot,
            timeout: 10_000,
        });
        const count = Number(stdout.trim());

        return Number.isSafeInteger(count) && count > 0 ? count : undefined;
    } catch {
        return undefined;
    }
}

/** Builds a Linux server package directly from a repository checkout for dev Install / Update. */
export async function buildDevServerPackage(
    repoRoot: string,
    version: number,
    arch: ServerArchitecture,
    options: { bun?: string; signal?: AbortSignal; exec?: typeof runFile } = {}
): Promise<Uint8Array> {
    if (!Number.isSafeInteger(version) || version <= 0) throw new Error('Invalid dev server version');

    const outDir = await mkdtemp(path.join(tmpdir(), 'clowdy-dev-server-'));
    const bun = options.bun || 'bun';
    const exec = options.exec ?? runFile;
    const target = `linux-${arch}`;
    const archiveName = `clowdy-server-${version}-${target}.tar.gz`;

    try {
        options.signal?.throwIfAborted();
        await exec(bun, [path.join(repoRoot, BUNDLE_SCRIPT), outDir, String(version), target], {
            cwd: repoRoot,
            timeout: BUILD_TIMEOUT_MS,
            signal: options.signal,
        });
        options.signal?.throwIfAborted();

        return new Uint8Array(await readFile(path.join(outDir, archiveName)));
    } finally {
        await rm(outDir, { recursive: true, force: true });
    }
}
