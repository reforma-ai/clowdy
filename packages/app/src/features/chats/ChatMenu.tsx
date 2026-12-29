import { Menu, MenuItem, MenuSeparator } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Archive, ArrowDown, ArrowUp, EditPen, NewChat, Split, Trash } from '@clowdy/icons/14';

import type { Chat } from '@clowdy/protocol';
import type { ChatActions } from './useChatActions';

export interface ChatMenuProps {
    chat: Chat;
    actions: ChatActions;
    /** Closes the popover the menu is in. Called before the action runs. */
    onClose: () => void;
}

/** What can be done to a chat: the content of the `⋯` popover and of the right-click menu of its row in the list, and of the `⋯` after its title. */
export function ChatMenu({ chat, actions, onClose }: ChatMenuProps) {
    const busy = actions.busy(chat);

    return (
        <PopoverScroll>
            <Menu
                aria-label={m.desktop_conversation_chat_actions()}
                size="sm"
                onAction={key => {
                    onClose();

                    if (key === 'fork') actions.branch(chat, false);
                    else if (key === 'handoff') actions.branch(chat, true);
                    else if (key === 'download') actions.download(chat);
                    else if (key === 'rename') actions.rename(chat);
                    else if (key === 'promote') actions.promote(chat);
                    else if (key === 'archive') actions.archive(chat);
                    else if (key === 'delete') actions.remove(chat);
                }}
            >
                <MenuItem
                    id="fork"
                    icon={<Split />}
                    text={m.desktop_conversation_fork()}
                    isDisabled={!actions.canFork(chat)}
                />
                <MenuItem
                    id="handoff"
                    icon={<NewChat />}
                    text={m.desktop_conversation_hand_off_to_a_new_chat()}
                    isDisabled={!chat.orchestratorRunId}
                />
                <MenuItem id="download" icon={<ArrowDown />} text={m.desktop_settings_copy_download()} />
                <MenuSeparator />
                <MenuItem id="rename" icon={<EditPen />} textValue={m.common_rename()}>
                    {m.common_rename()}
                </MenuItem>
                {chat.parentChatId && (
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
