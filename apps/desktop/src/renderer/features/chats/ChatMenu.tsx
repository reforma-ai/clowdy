import { Menu, MenuItem, MenuSeparator } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Archive, ArrowDown, ArrowUp, EditPen, NewChat, Split, Trash } from '@clowdy/icons/14';

export interface ChatMenuProps {
    /** Why the chat can be neither archived nor deleted now (its agents, or the agents of its threads, are working); absent when it can. */
    busy?: string;
    /** Closes the popover the menu is in. Called before the action runs. */
    onClose: () => void;
    onRename: () => void;
    onFork: () => void;
    onHandoff: () => void;
    onDownload: () => void;
    canBranch: boolean;
    canFork: boolean;
    onPromote?: () => void;
    onArchive: () => void;
    onDelete: () => void;
}

/** What can be done to a chat in the list: the content of its `⋯` popover and of its right-click menu. */
export function ChatMenu({
    busy,
    onClose,
    onRename,
    onFork,
    onHandoff,
    onDownload,
    canBranch,
    canFork,
    onPromote,
    onArchive,
    onDelete,
}: ChatMenuProps) {
    return (
        <PopoverScroll>
            <Menu
                aria-label={m.desktop_conversation_chat_actions()}
                size="sm"
                onAction={key => {
                    onClose();

                    if (key === 'fork') onFork();
                    else if (key === 'handoff') onHandoff();
                    else if (key === 'download') onDownload();
                    else if (key === 'rename') onRename();
                    else if (key === 'promote') onPromote?.();
                    else if (key === 'archive') onArchive();
                    else if (key === 'delete') onDelete();
                }}
            >
                <MenuItem id="fork" icon={<Split />} text="Fork" isDisabled={!canFork} />
                <MenuItem id="handoff" icon={<NewChat />} text="Hand off to a new chat" isDisabled={!canBranch} />
                <MenuItem id="download" icon={<ArrowDown />} text="Download" />
                <MenuSeparator />
                <MenuItem id="rename" icon={<EditPen />} textValue="Rename">
                    Rename
                </MenuItem>
                {onPromote && (
                    <MenuItem
                        id="promote"
                        icon={<ArrowUp />}
                        textValue="Move to root chats"
                        isDisabled={busy !== undefined}
                    >
                        Move to root chats
                    </MenuItem>
                )}
                <MenuItem id="archive" icon={<Archive />} textValue="Archive" isDisabled={busy !== undefined}>
                    Archive
                </MenuItem>
                <MenuSeparator />
                <MenuItem id="delete" icon={<Trash />} textValue="Delete" isDanger isDisabled={busy !== undefined}>
                    Delete
                </MenuItem>
            </Menu>
        </PopoverScroll>
    );
}
