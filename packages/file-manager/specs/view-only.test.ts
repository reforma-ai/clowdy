import { describe, expect, it } from 'vitest';

import { FileManager } from '../src/FileManager';
import { MemoryFileSystem } from '../src/memory/MemoryFileSystem';

async function start() {
    const manager = new FileManager({
        provider: new MemoryFileSystem({ 'a.ts': 'one\n', 'src/b.ts': 'two\n' }),
        clipboard: { read: async () => [], write: async () => undefined, paste: async () => undefined },
    });

    await manager.start();

    return manager;
}

describe('view only', () => {
    it('refuses to create, rename, move, delete and paste', async () => {
        const manager = await start();

        manager.setViewOnly(true);

        expect(manager.readonly).toBe(true);
        expect(manager.canPaste).toBe(false);
        await manager.operations.createFile('', 'new.ts');
        await manager.operations.createDirectory('', 'folder');
        await manager.operations.rename('a.ts', 'c.ts');
        await manager.operations.move(['a.ts'], 'src');
        await manager.operations.delete(['a.ts']);
        await manager.refresh();

        expect([...manager.tree.entries.keys()].sort()).toEqual(['a.ts', 'src', 'src/b.ts']);
        manager.dispose();
    });

    it('makes documents that are open and ones opened later read only, and lets them be edited again', async () => {
        const manager = await start();
        const before = (await manager.open('a.ts'))!;

        expect(before.state!.readOnly).toBe(false);
        manager.setViewOnly(true);
        const after = (await manager.open('src/b.ts'))!;

        expect(before.state!.readOnly).toBe(true);
        expect(after.state!.readOnly).toBe(true);

        manager.setViewOnly(false);

        expect(before.state!.readOnly).toBe(false);
        expect(after.state!.readOnly).toBe(false);
        manager.dispose();
    });

    it('keeps unsaved edits and saves none of them until it ends', async () => {
        const manager = await start();
        const document = (await manager.open('a.ts'))!;

        document.replaceText('edited\n');
        manager.setViewOnly(true);

        expect(await document.save()).toBe(false);
        expect(document.dirty).toBe(true);

        manager.setViewOnly(false);

        expect(await document.save()).toBe(true);
        manager.dispose();
    });
});

describe('what is in front', () => {
    it('is the tree until a file is opened, and tabs that are reopened leave it there', async () => {
        const manager = await start();

        await manager.restore({ paths: ['a.ts'], active: 'a.ts' });
        expect(manager.front).toBe('tree');

        await manager.open('src');
        expect(manager.front).toBe('tree');

        await manager.open('a.ts');
        expect(manager.front).toBe('file');

        manager.bringToFront('tree');
        await manager.open('a.ts');
        expect(manager.front).toBe('file');
        manager.dispose();
    });
});
