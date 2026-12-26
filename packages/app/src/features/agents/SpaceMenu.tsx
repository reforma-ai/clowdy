import { MenuItem } from '@clowdy/components/List';
import { Popover, type PopoverProps } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { AddFolder, Archive, EyeOff, Settings, WorktreeFolder } from '@clowdy/icons/14';
import { useRef } from 'react';

import { ProjectProvider, useRootStore } from '../../stores';
import { hideSpace } from '../settings/projects/projectActions';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { spaceFolderSetupConnection } from '../spaceFolders/SpaceFolders';
import { ArchiveList } from './ArchiveButton';

import type { Chat, ChatId, Project } from '@clowdy/protocol';
import type { RefObject } from 'react';
import type { ProjectState } from '../../stores';

/** Archived chats of a loaded `ProjectState`. */
export function archivedChatsOf(projectState: ProjectState): (Chat & { archivedAt: number })[] {
    return projectState.chatList.filter(
        (chat): chat is typeof chat & { archivedAt: number } => chat.archivedAt !== undefined
    );
}

/** The space-level actions shared by the Space menu and the Space switcher context menu. */
export function SpaceMenuItems({
    project,
    shared = false,
    onArchive,
}: {
    project: Project;
    shared?: boolean;
    onArchive: () => void;
}) {
    const root = useRootStore();
    const backendOnly = shared || (root.selectedProjectId === project.id && root.backendOnlySelected);
    const canEditFolders =
        !project.personal && (!backendOnly || spaceFolderSetupConnection(root, root.spaceForUiProject(project.id)));
    const editFolders = () => {
        openSpaceFoldersDialog({ root, project });
    };

    return (
        <>
            {canEditFolders && (
                <MenuItem
                    id="add-folder"
                    text={m.desktop_settings_edit_space_folders_action()}
                    icon={<AddFolder />}
                    onAction={editFolders}
                />
            )}
            <MenuItem
                id="settings"
                text={m.desktop_space_settings_open()}
                icon={<Settings />}
                onAction={() => root.ui.openProjectSettings(project.id)}
            />
            {!!project.folders.length && (
                <MenuItem
                    id="manage-worktrees"
                    text={m.desktop_worktree_manage()}
                    icon={<WorktreeFolder />}
                    onAction={() => root.ui.openWorktreeSettings(project.id)}
                />
            )}
            {!shared && (
                <MenuItem
                    id="archive"
                    text={m.desktop_settings_copy_archived_chats()}
                    icon={<Archive />}
                    onAction={onArchive}
                />
            )}
            {!project.personal && (
                <MenuItem
                    id="hide"
                    text={m.desktop_space_hide_here()}
                    icon={<EyeOff />}
                    onAction={() => hideSpace(root, project)}
                />
            )}
        </>
    );
}

/** Archived chats popover anchored to a Space trigger, providing its `ProjectState` context. */
export function SpaceArchivePopover({
    projectState,
    chats,
    isLoading = false,
    error,
    triggerRef,
    isOpen,
    onOpenChange,
    placement = 'bottom end',
    className,
    onOpenChat,
}: {
    projectState: ProjectState | undefined;
    chats: (Chat & { archivedAt: number })[];
    isLoading?: boolean;
    error?: string;
    triggerRef: RefObject<Element | null>;
    isOpen: boolean;
    onOpenChange: (open: boolean) => void;
    placement?: PopoverProps['placement'];
    className?: string;
    onOpenChat?: (chatId: ChatId) => void;
}) {
    const restoreArchiveFocus = useRef(false);

    if (!projectState) return null;

    return (
        <Popover
            triggerRef={triggerRef}
            isOpen={isOpen}
            onOpenChange={open => {
                onOpenChange(open);
                if (!open && restoreArchiveFocus.current) {
                    restoreArchiveFocus.current = false;
                    const target = triggerRef.current;
                    if (target instanceof HTMLElement) requestAnimationFrame(() => target.focus());
                }
            }}
            placement={placement}
            spacing="xs"
            width={280}
            className={className}
        >
            <div
                onKeyDownCapture={event => {
                    if (event.key === 'Escape' && event.currentTarget.contains(event.target as Node))
                        restoreArchiveFocus.current = true;
                }}
            >
                <ProjectProvider value={projectState}>
                    <ArchiveList
                        chats={chats}
                        isLoading={isLoading}
                        error={error}
                        showContext
                        onClose={() => onOpenChange(false)}
                        onOpenChat={onOpenChat}
                        autoFocus
                    />
                </ProjectProvider>
            </div>
        </Popover>
    );
}
