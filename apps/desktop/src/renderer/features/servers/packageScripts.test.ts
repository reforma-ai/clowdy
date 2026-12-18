import { MemoryFileSystem } from '@clowdy/file-manager/memory';
import { parse } from 'jsonc-parser';
import { describe, expect, it } from 'vitest';

import { discoverPackageScripts, savePackageScript } from './packageScripts';

const LAUNCH = '.clowdy/launch.json';
const bunDev = { name: 'dev', cwd: '', manager: 'bun' } as const;

async function text(files: MemoryFileSystem, path: string) {
    const file = await files.read(path);
    if (file.kind !== 'text') throw new Error(`${path} is not text`);

    return file.text;
}

describe('package scripts', () => {
    it('uses the project’s lockfile and keeps a workspace script in its package directory', async () => {
        const files = new MemoryFileSystem({
            'bun.lock': '',
            'package.json': '{ "workspaces": ["apps/*"], "scripts": { "dev": "vite", "--help": "exit 1" } }',
            'apps/web/package.json': '{ "scripts": { "dev": "vite" } }',
            'examples/site/package.json': '{ "scripts": { "start": "node index.js" } }',
        });

        const scripts = await discoverPackageScripts(files);
        expect(scripts).toEqual([bunDev, { name: 'dev', cwd: 'apps/web', manager: 'bun' }]);
        await savePackageScript(files, undefined, scripts[1]);
        expect(JSON.parse(await text(files, LAUNCH)).configurations).toEqual([
            { name: 'dev (apps/web)', cwd: 'apps/web', runtimeExecutable: 'bun', runtimeArgs: ['run', 'dev'] },
        ]);
    });

    it.each([',', ''])('keeps inherited comments and configurations with trailing delimiter %j', async delimiter => {
        const original = `{
    "version": "0.0.1",
    "configurations": [
        // Keep the development preview
        { "name": "dev", "url": "https://example.test/" }${delimiter} // Preview link
    ],
}\n`;
        const checkout = new MemoryFileSystem({ [LAUNCH]: original });
        const worktree = new MemoryFileSystem();

        await savePackageScript(worktree, checkout, bunDev);

        const updated = await text(worktree, LAUNCH);
        expect({
            untouched: await text(checkout, LAUNCH),
            annotatedEntry: updated.includes(
                '// Keep the development preview\n        { "name": "dev", "url": "https://example.test/" }, // Preview link'
            ),
            launch: parse(updated, [], { allowTrailingComma: true }),
        }).toEqual({
            untouched: original,
            annotatedEntry: true,
            launch: {
                version: '0.0.1',
                configurations: [
                    { name: 'dev', url: 'https://example.test/' },
                    { name: 'dev (2)', runtimeExecutable: 'bun', runtimeArgs: ['run', 'dev'] },
                ],
            },
        });
    });

    it('keeps concurrent additions and writes a repeated script once', async () => {
        const files = new MemoryFileSystem();
        const build = { ...bunDev, name: 'build' };

        await Promise.all([
            savePackageScript(files, undefined, bunDev),
            savePackageScript(files, undefined, build),
            savePackageScript(files, undefined, bunDev),
        ]);

        const launch = JSON.parse(await text(files, LAUNCH));
        expect(launch.configurations).toEqual([
            { name: 'dev', runtimeExecutable: 'bun', runtimeArgs: ['run', 'dev'] },
            { name: 'build', runtimeExecutable: 'bun', runtimeArgs: ['run', 'build'] },
        ]);
    });
});
