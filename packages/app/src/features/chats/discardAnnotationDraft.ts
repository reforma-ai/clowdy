import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { TransportError } from '../../daemon/transport';
import { newChatDraftKey } from './composerDrafts';
import { isDraftSending, setDraftSending } from './draftSending';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { NewChatDrafts } from '../../stores/NewChatDrafts';

/** Keep the local journal until the daemon confirms its idempotent tombstone. */
export async function discardAnnotationDraft(
    drafts: NewChatDrafts,
    transport: Pick<Transport, 'deleteAnnotationDraft' | 'getAnnotationDraft'>,
    projectId: ProjectId,
    id: string,
    key: string
): Promise<boolean> {
    if (isDraftSending(key) || !drafts.beginDiscard(id)) return false;
    setDraftSending(key, true);
    // The composer is keyed by the sidebar Space, but the tombstone belongs to the device's project.
    const remoteKey = `${newChatDraftKey(projectId)}:${id}`;
    try {
        await transport.deleteAnnotationDraft(projectId, remoteKey);
        return drafts.remove(id);
    } catch (error) {
        if (error instanceof TransportError && error.status === 409) {
            try {
                const binding = await transport.getAnnotationDraft(projectId, remoteKey);
                if (binding.state === 'unbound') {
                    if (!drafts.cancelDiscard(id)) throw new Error('Could not save draft');
                    toast.warning({
                        message: m.desktop_this_draft_contains_comments_or_a_capture_from_another_window(),
                    });
                    return false;
                }
                if (binding.state === 'bound' || binding.state === 'discarded') return drafts.remove(id);
                throw new Error('Unknown draft binding');
            } catch {
                toast.error({ message: m.desktop_could_not_check_the_draft_try_again() });
            }
        } else {
            toast.error({ message: m.desktop_could_not_delete_draft_try_again() });
        }
        return false;
    } finally {
        setDraftSending(key, false);
    }
}
