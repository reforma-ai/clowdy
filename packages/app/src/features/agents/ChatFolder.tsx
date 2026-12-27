import { MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Folder, Version, WorktreeFolder } from '@clowdy/icons/14';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { type OpenTarget, OpenWithMenu, useFolderGit, useFolderRepair } from '../openWith';
import { useIsFolderGone } from '../spaceFolders/useFolderSetupState';
import { worktreeMenuExtras } from '../worktrees/worktreeMenuExtras';
import { ChipTrigger } from './ChipTrigger';
import { MoveChatWorktreeItem } from './MoveChatWorktreeItem';
import { openNewChatIn } from './openNewChat';
import { PlaceTooltip } from './PlaceTooltip';
import { worktreeKey, worktreeNameScope } from './worktreeCards';

import type { Chat, ChatWorkspace, FolderWorktrees, ProjectFolder } from '@clowdy/protocol';

export interface ChatFolderProps {
    name: string;
    folder: ProjectFolder;
    /** The folder is gone from the disk. */
    missing: boolean;
    /** The worktree the chat works in, if it does. */
    workspace?: ChatWorkspace;
    /** The sidebar's listing, including workspace IDs for Git's canonical paths. */
    worktreeGroup?: FolderWorktrees;
    chat?: Chat;
    /** Whether to show the folder alongside the workspace. */
    showFolder?: boolean;
}

/** The current place of an existing chat, with path actions and guarded worktree management. */
export function ChatFolder({
    name,
    folder,
    missing,
    workspace,
    worktreeGroup,
    chat,
    showFolder = true,
}: ChatFolderProps) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const binding = useWorkspaceBinding();
    const secondaryReady = root.secondaryDataReady;
    const git = useFolderGit(project.id, folder.id, workspace, secondaryReady);
    const transport = usePlaceTransport();
    const isFolderGone = useIsFolderGone(transport, project.id, folder.id) && workspace === undefined;
    const gone = missing || isFolderGone || git?.gone === true;
    const path = workspace?.path ?? folder.path;
    const repair = useFolderRepair(folder, gone && workspace === undefined);
    const daemonId = binding?.daemonId ?? root.resolveDaemonId({ projectId: project.id });
    const nameScope = worktreeNameScope(project.id, daemonId, binding?.isLocal === false ? binding.space : undefined);
    const worktreePath = workspace && worktreeGroup?.worktrees.find(tree => tree.workspaceId === workspace.id)?.path;
    const worktreeName = workspace
        ? root.ui.worktreeNames.find(nameScope, [
              worktreeKey(workspace.folderId, workspace.path),
              ...(worktreePath ? [worktreeKey(workspace.folderId, worktreePath)] : []),
          ])?.name
        : undefined;
    const branch = git?.branch;
    const place = worktreeName ?? branch ?? (workspace ? m.desktop_conversation_worktree() : undefined);
    // A non-git folder still needs a name when it is the project's only folder.
    const detail = branch ? (git?.detached ? `detached at ${branch}` : `branch ${branch}`) : undefined;
    const ariaLabel = `Current place: ${[showFolder || !place ? name : undefined, workspace ? m.desktop_conversation_worktree() : undefined, worktreeName, detail].filter(Boolean).join(', ')}`;
    const note = gone
        ? workspace
            ? m.desktop_conversation_this_worktree_no_longer_exists()
            : repair?.clone
              ? m.desktop_space_folders_not_cloned()
              : m.desktop_conversation_this_folder_no_longer_exists()
        : undefined;
    const tooltip = (
        <PlaceTooltip
            path={path}
            worktree={!!workspace}
            note={note}
            detached={git?.detached}
            branch={worktreeName ? branch : undefined}
        />
    );
    const icon = workspace ? (
        <WorktreeFolder aria-hidden="true" />
    ) : branch ? (
        <Version aria-hidden="true" />
    ) : (
        <Folder aria-hidden="true" />
    );

    const target: OpenTarget = {
        projectId: project.id,
        folder,
        path,
        relative: '',
        kind: 'directory',
        ...(workspace && { workspace }),
    };

    return (
        <MenuTrigger>
            <ChipTrigger
                icon={icon}
                folder={showFolder && place ? name : undefined}
                label={place ?? name}
                aria-label={ariaLabel}
                tooltip={tooltip}
                missing={gone}
            />
            <Popover placement="bottom start" spacing="xs">
                <OpenWithMenu
                    target={target}
                    missing={gone}
                    repair={repair}
                    git={git}
                    moveChatItem={
                        chat && !gone && (workspace?.ready || branch) ? (
                            <MoveChatWorktreeItem
                                chat={chat}
                                folder={folder}
                                nameScope={nameScope}
                                worktreeGroup={worktreeGroup}
                            />
                        ) : undefined
                    }
                    onNewChat={() => {
                        const daemonId = root.resolveDaemonId({ projectId: project.id });
                        openNewChatIn(project, ui, folder, workspace, daemonId);
                    }}
                    extra={
                        workspace
                            ? worktreeMenuExtras({
                                  root,
                                  projectId: project.id,
                                  folderId: folder.id,
                                  path,
                                  workspaceId: workspace.id,
                                  previewLabel: branch,
                              })
                            : undefined
                    }
                    aria-label={
                        workspace ? m.desktop_conversation_worktree_actions() : m.desktop_conversation_open_folder()
                    }
                />
            </Popover>
        </MenuTrigger>
    );
}
