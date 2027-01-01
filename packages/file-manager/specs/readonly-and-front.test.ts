import { describe, expect, it } from 'vitest';

import { FileManager } from '../src/FileManager';
import { MemoryFileSystem } from '../src/memory/MemoryFileSystem';

async function start({ readonly = false } = {}) {
    const provider = new MemoryFileSystem({ 'a.ts': 'one\n', 'src/b.ts': 'two\n' });

    Object.assign(provider, { capabilities: { readonly } });

    const manager = new FileManager({
        provider,
        clipboard: { read: async () => [], write: async () => undefined, paste: async () => undefined },
    });

    await manager.start();

    return manager;
}

describe('a provider that allows no edits', () => {
    it('refuses to create, rename, move, delete and paste', async () => {
        const manager = await start({ readonly: true });

        expect(manager.readonly).toBe(true);
        expect(manager.canPaste).toBe(false);
        await manager.operations.createFile('', 'new.ts');
        await manager.operations.createDirectory('', 'folder');
        await manager.operations.rename('a.ts', 'c.ts');
        await manager.operations.move(['a.ts'], 'src');
        await manager.operations.delete(['a.ts']);
        await manager.refresh();

        expect((await manager.open('a.ts'))!.state!.readOnly).toBe(true);
        expect([...manager.tree.entries.keys()].sort()).toEqual(['a.ts', 'src', 'src/b.ts']);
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
