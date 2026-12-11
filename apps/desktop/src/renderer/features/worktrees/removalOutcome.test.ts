import { expect, it, vi } from 'vitest';

import { removalOutcome } from './removalOutcome';

it('retains operation identity before confirm and recovers a lost response without replay', async () => {
    let retained: string | undefined;
    const confirm = vi.fn(async () => {
        expect(retained).toBe('operation');
        throw new Error('Lost response');
    });
    const status = vi.fn(async () => ({
        id: 'operation',
        state: 'started' as const,
        disposition: 'archive' as const,
        participants: [],
        progress: null,
    }));
    const result = await removalOutcome(
        { confirm, status },
        {
            state: 'ready',
            previewId: 'preview',
            operationId: 'operation',
            expiresAt: Date.now() + 10000,
            expectedPlace: { projectId: 'p', chatId: 'c', folderId: 'f', workspaceId: 'w' },
            participants: [],
        },
        { disposition: 'archive', discard: true, deleteBranch: true },
        id => {
            retained = id;
        }
    );
    expect(result.state).toBe('started');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith({
        previewId: 'preview',
        disposition: 'archive',
        discard: true,
        deleteBranch: true,
    });
    expect(status).toHaveBeenCalledWith('operation');
});
