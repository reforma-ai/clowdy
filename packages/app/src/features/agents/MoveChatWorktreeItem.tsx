import { Menu, MenuHeader, MenuItem, MenuSeparator, SubmenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight, Plus, WorktreeFolder } from '@clowdy/icons/14';
import { isTerminalRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { displayError } from '../../shared/i18nDaemon';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openCreateWorktree } from '../worktrees/CreateWorktreeDialog';
import { useProjectWorktreeFolders } from '../worktrees/useProjectWorktrees';
import { folderById, orchestratorOf, visibleChats } from './agentTree';
import { useFolderRepository } from './useFolderRepository';
import { WorktreeMenuItem } from './WorktreeMenuItem';
import { chatsUsing, repositoryOf, samePath, worktreeLabel } from './workspaceChoice';
import { findWorktreeCard, type WorktreeCard, worktreeCards, worktreeKey, worktreeRank } from './worktreeCards';

import type { Chat, FolderWorktrees, GitWorktree, ProjectFolder } from '@clowdy/protocol';

interface MoveChatWorktreeProps {
    chat: Chat;
    folder: ProjectFolder;
    nameScope: string;
    worktreeGroup?: FolderWorktrees;
}

export function MoveChatWorktreeItem(props: MoveChatWorktreeProps) {
    const { chat } = props;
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
                <MoveChatDestinations {...props} />
            </Popover>
        </SubmenuTrigger>
    );
}

const MoveChatDestinations = observer(function MoveChatDestinations({
    chat,
    folder,
    nameScope,
    worktreeGroup,
}: MoveChatWorktreeProps) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const repository = useFolderRepository(project.id, folder.id);
    const git = repositoryOf(repository);
    const { folders } = useProjectWorktreeFolders(project.id, !worktreeGroup && Boolean(git?.worktrees.length));
    const group = worktreeGroup ?? folders?.find(group => group.folderId === folder.id);
    const current = chat.workspace;
    const currentPath = current && group?.worktrees.find(tree => tree.workspaceId === current.id)?.path;
    const destinations = git?.worktrees.filter(
        tree => Boolean(current || !tree.main) && !samePath(tree.path, currentPath ?? current?.path ?? folder.path)
    );
    const chats = [...project.chats.values()];
    const cards = worktreeCards(
        visibleChats(chats),
        chats,
        project.project.folders,
        group ? [group] : undefined,
        undefined,
        ui.worktreeOrder
    );
    const rank = new Map(ui.worktreeOrder.map((key, index) => [key, index]));
    const nameOf = (tree: GitWorktree, card: WorktreeCard | undefined) =>
        tree.main
            ? undefined
            : root.ui.worktreeNames.find(nameScope, [
                  card?.key ?? worktreeKey(folder.id, tree.path),
                  ...(card?.orderAliases ?? []),
              ])?.name;
    const rankOf = (tree: GitWorktree, card: WorktreeCard | undefined) =>
        card ? worktreeRank(card, rank) : (rank.get(worktreeKey(folder.id, tree.path)) ?? Infinity);
    const orderedDestinations = destinations
        ?.map(tree => {
            const card = findWorktreeCard(cards, folder.id, tree.path);
            const count = tree.main
                ? chats.filter(
                      candidate =>
                          !candidate.workspace &&
                          candidate.archivedAt === undefined &&
                          candidate.parentChatId === undefined &&
                          !candidate.sideChat &&
                          folderById(project.project.folders, candidate.folderId).id === folder.id
                  ).length
                : chatsUsing(chats, tree.path, card?.actual?.workspaceId).length;
            const used = Boolean(card?.used) || count > 0;
            return { tree, card, count, used, rank: rankOf(tree, card) };
        })
        .sort(
            (a, b) =>
                Number(Boolean(b.tree.main)) - Number(Boolean(a.tree.main)) ||
                Number(b.used) - Number(a.used) ||
                (a.rank === b.rank ? 0 : a.rank - b.rank)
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
        const name = nameOf(tree, findWorktreeCard(cards, folder.id, tree.path));
        toast.success({ message: m.desktop_conversation_moved_to_place({ place: name ?? worktreeLabel(tree) }) });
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
                {orderedDestinations?.length ? <MenuSeparator /> : null}
                {repository.status === 'loading' && <MenuHeader>{m.desktop_worktree_loading()}</MenuHeader>}
                {repository.status === 'failed' && <MenuHeader>{m.desktop_git_unavailable()}</MenuHeader>}
                {orderedDestinations?.map(({ tree, card, count }) => (
                    <WorktreeMenuItem
                        key={tree.path}
                        id={tree.path}
                        worktree={tree}
                        name={tree.main ? m.desktop_conversation_main_worktree() : nameOf(tree, card)}
                        chatCount={count}
                    />
                ))}
            </Menu>
        </PopoverScroll>
    );
});
