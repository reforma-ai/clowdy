import { observer } from 'mobx-react-lite';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState } from '../../stores';
import { gitStatusComparison } from '../changes/gitFacts';
import { useGitFacts } from '../changes/useGitFacts';
import { chatPlace } from '../sidePanel/currentPlace';
import { chatFolder } from './agentTree';
import { BranchPullRequestBadge } from './BranchPullRequestBadge';
import styles from './ChatCheckoutBadge.module.css';

import type { Chat } from '@clowdy/protocol';

/**
 * The pull request of the checkout a chat works in, or how many commits it is ahead of its base: what the header of the checkout says in the chat list, for a phone, where the
 * list is out of sight. Nothing when there is neither.
 */
export const ChatCheckoutBadge = observer(function ChatCheckoutBadge({ chat }: { chat: Chat }) {
    const project = useProjectState();
    const transport = usePlaceTransport();
    const { folders } = project.project;
    const place = chatPlace(folders, chat, chatFolder(project.chats, folders, chat.id)?.folder);
    const { folder, workspace } = place;
    const status = useGitFacts(project.id, place)?.status.value;
    const checkout = gitStatusComparison(status);

    if (!checkout) return null;

    return (
        <BranchPullRequestBadge
            // A menu or an answer of one checkout never stays for the next one.
            key={JSON.stringify([project.id, folder.id, workspace?.id])}
            branchKey={
                status?.isRepository && status.origin
                    ? { projectId: project.id, folderId: folder.id, branch: checkout.branch }
                    : undefined
            }
            className={styles.badge}
            visible
            crossWorktree={false}
            worktree={checkout}
            aheadMenu={{ projectId: project.id, folder, transport, main: !workspace, workspace }}
        />
    );
});
