import { toast } from '@clowdy/components/Toast';

import { TransportError } from '../../daemon/transport';
import { isDraftSending, setDraftSending } from './draftSending';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { NewChatDrafts } from '../../stores/NewChatDrafts';

/** Keep the local journal until the daemon confirms its idempotent tombstone. */
export async function discardAnnotationDraft(
    drafts: NewChatDrafts,
    transport: Pick<Transport, 'deleteAnnotationDraft' | 'getAnnotationDraft' | 'getProjectSnapshot'>,
    projectId: ProjectId,
    id: string,
    key: string
): Promise<boolean> {
    if (isDraftSending(key) || !drafts.beginDiscard(id)) return false;
    setDraftSending(key, true);
    try {
        await transport.deleteAnnotationDraft(projectId, key);
        return drafts.remove(id);
    } catch (error) {
        if (error instanceof TransportError && error.status === 409) {
            try {
                const binding = await transport.getAnnotationDraft(projectId, key);
                if (binding.state === 'unbound') {
                    if (!drafts.cancelDiscard(id)) throw new Error('Could not save draft');
                    toast.warning({ message: 'This draft contains comments or a capture from another window' });
                    return false;
                }
                if (binding.state !== 'bound' || typeof binding.chatId !== 'string' || !binding.chatId)
                    throw new Error('Unknown draft binding');
                const snapshot = await transport.getProjectSnapshot(projectId);
                const missing = !snapshot.chats.some(chat => chat.id === binding.chatId);
                if (!drafts.preserveBoundDraft(id, binding.chatId, missing)) throw new Error('Could not save draft');
                toast.warning({
                    message: missing
                        ? 'The chat for this draft no longer exists'
                        : 'This draft was started in another window',
                });
            } catch {
                toast.error({ message: 'Could not check the draft; try again' });
            }
        } else {
            toast.error({ message: 'Could not delete draft; try again' });
        }
        return false;
    } finally {
        setDraftSending(key, false);
    }
}
