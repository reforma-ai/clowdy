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
                <MenuItem id="fork" icon={<Split />} text={m.desktop_conversation_fork()} isDisabled={!canFork} />
                <MenuItem
                    id="handoff"
                    icon={<NewChat />}
                    text={m.desktop_conversation_hand_off_to_a_new_chat()}
                    isDisabled={!canBranch}
                />
                <MenuItem id="download" icon={<ArrowDown />} text={m.desktop_settings_copy_download()} />
                <MenuSeparator />
                <MenuItem id="rename" icon={<EditPen />} textValue={m.common_rename()}>
                    {m.common_rename()}
                </MenuItem>
                {onPromote && (
                    <MenuItem
                        id="promote"
                        icon={<ArrowUp />}
                        textValue={m.desktop_chat_move_root()}
                        isDisabled={busy !== undefined}
                    >
                        {m.desktop_chat_move_root()}
                    </MenuItem>
                )}
                <MenuItem
                    id="archive"
                    icon={<Archive />}
                    textValue={m.desktop_conversation_archive()}
                    isDisabled={busy !== undefined}
                >
                    {m.desktop_conversation_archive()}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                    id="delete"
                    icon={<Trash />}
                    textValue={m.common_delete()}
                    isDanger
                    isDisabled={busy !== undefined}
                >
                    {m.common_delete()}
                </MenuItem>
            </Menu>
        </PopoverScroll>
    );
}
