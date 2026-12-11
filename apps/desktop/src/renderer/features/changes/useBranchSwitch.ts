import { useWorkspaceTransport } from '../../daemon/useWorkspaceTransport';
import { refreshFolderGit } from '../openWith';
import { type ChatWorkspaceScope, useChatWorkspace } from '../sidePanel/workspaceTarget';
import { type BranchStashes, branchStashesOf } from './BranchStashes';
import { type BranchSwitch, branchSwitchOf } from './BranchSwitch';
import { gitFactsOf, type PlaceFacts } from './gitFacts';

import type { Transport } from '../../daemon/transport';

/** Reads the place's facts again (the status, the changes and the Info rows) and the folder's branch (the chats' folder chips). */
const refreshPlace = (transport: Transport, facts: PlaceFacts, native: boolean) => () => {
    gitFactsOf(transport).refresh(facts.key);
    if (native) refreshFolderGit(facts.key.projectId, facts.key.folderId);
};

/** The branch switch of a place of the Changes sidebar. When a switch ends the place's facts are read again (the status, the changes and the Info rows) and so is the folder's branch (the chats' folder chips). */
export function useBranchSwitch(facts: PlaceFacts, workspace?: ChatWorkspaceScope): BranchSwitch {
    const context = useChatWorkspace();
    const transport = useWorkspaceTransport(workspace);

    return branchSwitchOf(
        facts,
        transport,
        refreshPlace(transport, facts, workspace === undefined && context === undefined)
    );
}

/** The managed stashes of a place of the Changes sidebar. A restore or a delete reads the place's facts and the folder's branch again, as a switch does. */
export function useBranchStashes(facts: PlaceFacts, workspace?: ChatWorkspaceScope): BranchStashes {
    const context = useChatWorkspace();
    const transport = useWorkspaceTransport(workspace);

    return branchStashesOf(
        facts,
        transport,
        refreshPlace(transport, facts, context === undefined && workspace === undefined)
    );
}
