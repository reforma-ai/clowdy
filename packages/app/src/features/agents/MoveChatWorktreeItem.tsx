import { Menu, MenuHeader, MenuItem, MenuSeparator, SubmenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight, Plus, WorktreeFolder } from '@clowdy/icons/14';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { displayError } from '../../shared/i18nDaemon';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openCreateWorktree } from '../worktrees/CreateWorktreeDialog';
import { orchestratorOf } from './agentTree';
import { useFolderRepository } from './useFolderRepository';
import { repositoryOf, samePath, worktreeLabel } from './workspaceChoice';
import { worktreeKey } from './worktreeCards';

import type { Chat, ProjectFolder } from '@clowdy/protocol';

export function MoveChatWorktreeItem({ chat, folder }: { chat: Chat; folder: ProjectFolder }) {
    const project = useProjectState();
    if (chat.parentChatId || chat.sideChat || chat.workflowRunId || chat.archivedAt !== undefined) return null;

    const run = orchestratorOf(chat, project.runs);
    const blocked = Boolean(chat.queue?.length || (run && !isTerminalRunStatus(run.status)));
    const label = m.desktop_conversation_move_to_another_worktree();

    return (
        <SubmenuTrigger>
            <MenuItem
                id="move-chat-worktree"
                textValue={label}
                icon={<WorktreeFolder />}
                endAffix={<ChevronRight />}
                isDisabled={blocked}
                description={blocked ? m.desktop_conversation_stop_the_chat_first() : undefined}
            >
                {label}
            </MenuItem>
            <Popover spacing="xs">
                <MoveChatDestinations chat={chat} folder={folder} />
            </Popover>
        </SubmenuTrigger>
    );
}

function MoveChatDestinations({ chat, folder }: { chat: Chat; folder: ProjectFolder }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const repository = useFolderRepository(project.id, folder.id);
    const destinations = repositoryOf(repository)?.worktrees.filter(
        tree => !samePath(tree.path, chat.workspace?.path ?? folder.path)
    );
    const expected = { folderId: chat.folderId, workspaceId: chat.workspace?.id };

    const move = async (path: string) => {
        const tree = destinations?.find(tree => tree.path === path);
        if (!tree) return;

        const result = await root.commandForProject(project, {
            type: 'chat.move',
            chatId: chat.id,
            folderId: folder.id,
            expected,
            worktreePath: tree.main ? undefined : tree.path,
        });
        if (!result.ok) {
            toast.error({ message: displayError(result.error) });
            return;
        }
        ui.expandWorktree(worktreeKey(folder.id, tree.path));
        toast.success({ message: m.desktop_conversation_moved_to_place({ place: worktreeLabel(tree) }) });
    };

    const create = () =>
        openCreateWorktree({
            root,
            projectId: project.id,
            folderId: folder.id,
            moveChat: (branchName, branchPrefix) =>
                root.commandForProject(project, {
                    type: 'chat.moveToNewWorktree',
                    chatId: chat.id,
                    branchName,
                    branchPrefix,
                    expected,
                }),
        });

    return (
        <PopoverScroll>
            <Menu
                aria-label={m.desktop_conversation_move_to_another_worktree()}
                size="sm"
                onAction={key => (key === 'new' ? create() : void move(String(key)))}
            >
                <MenuItem id="new" icon={<Plus />}>
                    {m.desktop_workspace_new_worktree()}…
                </MenuItem>
                {destinations?.length ? <MenuSeparator /> : null}
                {repository.status === 'loading' && <MenuHeader>{m.desktop_worktree_loading()}</MenuHeader>}
                {repository.status === 'failed' && <MenuHeader>{m.desktop_git_unavailable()}</MenuHeader>}
                {destinations?.map(tree => (
                    <MenuItem
                        key={tree.path}
                        id={tree.path}
                        icon={<WorktreeFolder />}
                        description={tree.main ? m.desktop_conversation_main_worktree() : undefined}
                    >
                        {worktreeLabel(tree)}
                    </MenuItem>
                ))}
            </Menu>
        </PopoverScroll>
    );
}
