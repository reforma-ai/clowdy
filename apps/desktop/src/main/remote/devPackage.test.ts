import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildDevServerPackage, devCheckoutVersion } from './devPackage';

const tempDirs: string[] = [];

async function makeTempDir() {
    const dir = await mkdtemp(path.join(tmpdir(), 'clowdy-dev-pkg-test-'));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('devCheckoutVersion', () => {
    it('returns undefined when server-bundle.ts does not exist in the directory', async () => {
        const dir = await makeTempDir();
        await expect(devCheckoutVersion(dir)).resolves.toBeUndefined();
    });

    it('parses the integer commit count when the checkout has server-bundle.ts', async () => {
        const dir = await makeTempDir();
        await mkdir(path.join(dir, 'apps/daemon/scripts'), { recursive: true });
        await writeFile(path.join(dir, 'apps/daemon/scripts/server-bundle.ts'), '// stub\n');

        await expect(devCheckoutVersion(dir, async () => ({ stdout: '1432\n', stderr: '' }))).resolves.toBe(1432);
    });
});

describe('buildDevServerPackage', () => {
    it('invokes server-bundle.ts into a temp directory, returns the tarball bytes, and cleans up', async () => {
        const dir = await makeTempDir();
        let capturedOutDir = '';
        const payload = Buffer.from('fake-tarball-bytes');

        const bytes = await buildDevServerPackage(dir, 1432, 'arm64', {
            bun: '/opt/bun/bin/bun',
            exec: async (file, args) => {
                expect(file).toBe('/opt/bun/bin/bun');
                expect(args[0]).toBe(path.join(dir, 'apps/daemon/scripts/server-bundle.ts'));
                expect(args[2]).toBe('1432');
                expect(args[3]).toBe('linux-arm64');
                capturedOutDir = args[1]!;
                await writeFile(path.join(capturedOutDir, 'clowdy-server-1432-linux-arm64.tar.gz'), payload);
                return { stdout: '', stderr: '' };
            },
        });

        expect(Buffer.from(bytes)).toEqual(payload);
        expect(existsSync(capturedOutDir)).toBe(false);
    });
});
