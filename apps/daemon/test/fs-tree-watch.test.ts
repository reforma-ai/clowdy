import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { watchTree } from '../src/fs/tree-watch';
import { put } from './fs-helpers';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { TreeWatch } from '../src/fs/tree-watch';

afterAll(cleanTempDirs);

const open: TreeWatch[] = [];

afterEach(() => open.splice(0).forEach(tree => tree.close()));

/** Watches a folder holding `files`, and collects every path the watch hears. */
async function watching(files: Record<string, string>, pruned: boolean) {
    const dir = realpathSync(tempDir('tree-watch'));

    put(dir, files);

    const heard = new Set<string | null>();
    const lost: number[] = [];
    const tree = watchTree(dir, { hear: path => heard.add(path), lost: () => lost.push(1) }, { pruned });

    open.push(tree);
    await tree.ready;

    // What was made just before the watch began may still be reported by the platform.
    await new Promise(resolve => setTimeout(resolve, 200));
    heard.clear();

    return { dir, tree, heard, lost };
}

const heardPath = (heard: Set<string | null>, path: string) => () => heard.has(path) || undefined;

describe('watching folder by folder', () => {
    test('watches every folder but the cut-off ones, and nothing that is a file', async () => {
        const { tree } = await watching(
            {
                'a.txt': '1',
                'src/deep/b.ts': '1',
                'src/c.ts': '1',
                'node_modules/p/lib/index.js': '1',
                'packages/x/node_modules/q/index.js': '1',
                '.git/refs/heads/main': '1',
            },
            true
        );

        expect(tree.watched()).toEqual(['', 'packages', 'packages/x', 'src', 'src/deep']);
    });

    test('hears a change in a folder deep below, and the creation of one file next to another', async () => {
        const { dir, heard } = await watching({ 'src/deep/b.ts': '1' }, true);

        writeFileSync(join(dir, 'src/deep/b.ts'), '2');
        writeFileSync(join(dir, 'src/deep/new.ts'), '1');

        await waitFor(heardPath(heard, 'src/deep/b.ts'), 'the change');
        await waitFor(heardPath(heard, 'src/deep/new.ts'), 'the new file');
    });

    test('a folder that appears is watched with what it holds, and what is made in it is heard', async () => {
        const { dir, tree, heard } = await watching({ 'a.txt': '1' }, true);

        mkdirSync(join(dir, 'made/one/two'), { recursive: true });

        await waitFor(() => tree.watched().includes('made/one/two') || undefined, 'the new folders watched');
        await waitFor(heardPath(heard, 'made'), 'the new folder told');

        heard.clear();
        writeFileSync(join(dir, 'made/one/two/file.txt'), '1');

        await waitFor(heardPath(heard, 'made/one/two/file.txt'), 'a file made in the new folder');
    });

    test('a folder that is deleted is let go of with the folders below it', async () => {
        const { dir, tree } = await watching({ 'keep/a.txt': '1', 'gone/x/y/b.txt': '1' }, true);

        expect(tree.watched()).toEqual(['', 'gone', 'gone/x', 'gone/x/y', 'keep']);

        rmSync(join(dir, 'gone'), { recursive: true });

        await waitFor(() => tree.watched().join() === ',keep' || undefined, 'the deleted folders let go of');
    });

    test('a folder replaced by another of the same name is watched afresh, and told for what it holds', async () => {
        const { dir, tree, heard } = await watching({ 'out/old/a.txt': '1' }, true);

        rmSync(join(dir, 'out'), { recursive: true });
        put(dir, { 'out/x.txt': '1', 'out/fresh/y.txt': '1' });

        await waitFor(() => tree.watched().join() === ',out,out/fresh' || undefined, 'the new folders watched');

        // Made before the new folders were watched, so only the look at what they hold can have told them.
        await waitFor(heardPath(heard, 'out/x.txt'), 'a file the replacement held');
        await waitFor(heardPath(heard, 'out/fresh/y.txt'), 'a file in a folder of the replacement');

        heard.clear();
        await new Promise(resolve => setTimeout(resolve, 100));
        writeFileSync(join(dir, 'out/fresh/b.txt'), '1');

        await waitFor(heardPath(heard, 'out/fresh/b.txt'), 'a file made in the replacement');
    });

    test('a folder that is moved is let go of where it was and watched where it is', async () => {
        const { dir, tree, heard } = await watching({ 'from/inner/a.txt': '1', 'other/b.txt': '1' }, true);

        renameSync(join(dir, 'from'), join(dir, 'other/to'));

        await waitFor(
            () => tree.watched().join() === ',other,other/to,other/to/inner' || undefined,
            'the folders watched where they are'
        );

        heard.clear();
        writeFileSync(join(dir, 'other/to/inner/c.txt'), '1');

        await waitFor(heardPath(heard, 'other/to/inner/c.txt'), 'a file made in the moved folder');
    });

    test('a cut-off folder that appears is heard of and not entered', async () => {
        const { dir, tree, heard } = await watching({ 'a.txt': '1' }, true);

        put(dir, { 'node_modules/p/lib/index.js': '1', 'sub/.git/HEAD': '1' });

        await waitFor(() => tree.watched().includes('sub') || undefined, 'the new folder watched');
        await waitFor(heardPath(heard, 'node_modules'), 'the cut-off folder heard of');

        expect(tree.watched()).toEqual(['', 'sub']);
    });

    test('hears nothing and holds nothing once closed', async () => {
        const { dir, tree, heard } = await watching({ 'a/b.txt': '1' }, true);

        tree.close();

        expect(tree.watched()).toEqual([]);

        writeFileSync(join(dir, 'a/b.txt'), '2');
        mkdirSync(join(dir, 'late'));
        await new Promise(resolve => setTimeout(resolve, 300));

        expect([...heard]).toEqual([]);
        expect(tree.watched()).toEqual([]);
    });

    test('a folder that does not exist cannot be watched', () => {
        expect(() =>
            watchTree(
                join(tempDir('tree-watch'), 'missing'),
                { hear: () => undefined, lost: () => undefined },
                { pruned: true }
            )
        ).toThrow();
    });
});

describe('watching a whole tree at once', () => {
    test('hears what changes, and nothing from a cut-off folder', async () => {
        const { dir, tree, heard } = await watching(
            { 'src/a.ts': '1', 'node_modules/p/index.js': '1', '.git/HEAD': '1' },
            false
        );

        expect(tree.watched()).toEqual([]);

        writeFileSync(join(dir, 'node_modules/p/index.js'), '2');
        mkdirSync(join(dir, 'node_modules/q'));
        writeFileSync(join(dir, 'node_modules/q/new.js'), '1');
        writeFileSync(join(dir, '.git/HEAD'), '2');
        writeFileSync(join(dir, 'src/a.ts'), '2');

        await waitFor(heardPath(heard, 'src/a.ts'), 'the change outside the cut-off folders');
        await new Promise(resolve => setTimeout(resolve, 200));

        expect([...heard].filter(path => path?.startsWith('node_modules/') || path?.startsWith('.git/'))).toEqual([]);
    });

    test('hears a cut-off folder itself appear', async () => {
        const { dir, heard } = await watching({ 'a.txt': '1' }, false);

        mkdirSync(join(dir, 'node_modules'));

        await waitFor(heardPath(heard, 'node_modules'), 'the cut-off folder heard of');
    });
});
