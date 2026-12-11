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
    choices: Omit<BackendChatWorktreeRemovalConfirm, 'previewId'>,
    retain: (id: string) => void
) {
    retain(preview.operationId);
    let result: BackendChatWorktreeRemovalStatus;
    try {
        result = await port.confirm({ ...choices, previewId: preview.previewId });
    } catch {
        result = await port.status(preview.operationId);
    }
    if (result.id !== preview.operationId) throw new Error('Removal operation mismatch');
    return result;
}
