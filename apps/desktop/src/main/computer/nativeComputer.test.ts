import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/unused' } }));

import { NativeComputer } from './nativeComputer';

it('reports an unavailable helper without an unhandled stdin error', async () => {
    if (process.platform !== 'darwin') return;
    const computer = new NativeComputer('/nonexistent-clowdy-test-helper');
    try {
        await expect(
            computer.execute({ chatId: 'test-chat', actionId: 'test-action', name: 'list_apps', arguments: '{}' })
        ).rejects.toThrow('Computer helper');
    } finally {
        computer.close();
    }
});
