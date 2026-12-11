import type {
    BackendChatWorktreeRemovalConfirm,
    BackendChatWorktreeRemovalPreview,
    BackendChatWorktreeRemovalStatus,
} from '@clowdy/protocol';

/** Persist identity before confirmation; on loss, read status and never replay the mutation */
export async function removalOutcome(
    port: {
        confirm: (body: BackendChatWorktreeRemovalConfirm) => Promise<BackendChatWorktreeRemovalStatus>;
        status: (id: string) => Promise<BackendChatWorktreeRemovalStatus>;
    },
    preview: BackendChatWorktreeRemovalPreview,
    disposition: 'archive' | 'delete',
    retain: (id: string) => void
) {
    retain(preview.operationId);
    let result: BackendChatWorktreeRemovalStatus;
    try {
        result = await port.confirm({ previewId: preview.previewId, disposition });
    } catch {
        result = await port.status(preview.operationId);
    }
    if (result.id !== preview.operationId) throw new Error('Removal operation mismatch');
    return result;
}
