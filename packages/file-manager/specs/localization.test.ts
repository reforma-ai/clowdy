import { setLocale } from '@clowdy/i18n';
import { afterEach, expect, it } from 'vitest';

import { FileManager } from '../src/FileManager';
import { MemoryFileSystem } from '../src/memory/MemoryFileSystem';

afterEach(() => setLocale('en'));

it('localizes core validation without changing paths or error codes', async () => {
    const provider = new MemoryFileSystem();
    const manager = new FileManager({ provider });
    for (const [locale, message] of [
        ['en', 'Enter a name'],
        ['es', 'Introduce un nombre'],
        ['ru', 'Введите имя'],
    ] as const) {
        setLocale(locale);
        expect(manager.operations.validateName('', '')).toBe(message);
        await expect(provider.read('missing.txt')).rejects.toMatchObject({ code: 'NotFound', path: 'missing.txt' });
    }
    manager.dispose();
});
