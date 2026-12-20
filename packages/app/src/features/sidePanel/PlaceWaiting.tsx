import { PanelEmptyState, PanelHeader } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';

import { ClosePanelButton } from './ClosePanelButton';

/**
 * What a tab of the side panel says while the open chat's worktree is not made: the chat's first turn makes it, and until then there is nothing of it to show, nor is the
 * folder's own checkout what the chat works in.
 */
export function PlaceWaiting() {
    return (
        <>
            <PanelHeader>
                <span />
                <PanelHeader.Actions>
                    <ClosePanelButton />
                </PanelHeader.Actions>
            </PanelHeader>
            <PanelEmptyState
                title={m.desktop_workspace_the_worktree_is_not_made_yet()}
                description={m.desktop_workspace_its_files_changes_documents_and_terminals_show_here_once_the_chat_s_first_message_has_made_it()}
            />
        </>
    );
}
