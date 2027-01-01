import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { AddWorktree } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { newChatDefaults } from '../chats/newChatDefaults';
import { BranchPrefixRow } from './BranchPrefixRow';

import type { ReactNode } from 'react';

const CHAT_WORKTREES = [
    {
        id: 'last',
        get label() {
            return m.desktop_last_used();
        },
    },
    {
        id: 'current',
        get label() {
            return m.desktop_settings_worktree_current_chat();
        },
    },
    {
        id: 'main',
        get label() {
            return m.desktop_settings_worktree_folder_checkout();
        },
    },
    {
        id: 'new',
        get label() {
            return m.desktop_settings_worktree_chat_new();
        },
    },
] as const;

/** The person's own defaults for worktrees, the same on every device: where a new chat starts and the branch prefix. Shown in both Worktrees and Source control settings. */
export const WorktreeDefaultsCard = observer(function WorktreeDefaultsCard({
    beforePrefix,
    children,
}: {
    beforePrefix?: ReactNode;
    children?: ReactNode;
}) {
    return (
        <SettingsLayout.Card>
            <SettingsLayout.Row
                searchId="worktrees.new-chat-worktree"
                icon={<AddWorktree size={16} />}
                title={m.desktop_settings_extra_new_chat_worktree()}
                description={m.desktop_settings_extra_where_the_new_chat_button_and_shortcut_start_a_chat()}
            >
                <Select
                    aria-label={m.desktop_settings_extra_new_chat_worktree()}
                    size="sm"
                    items={CHAT_WORKTREES}
                    selectedKey={newChatDefaults.worktree}
                    onSelectionChange={(key: unknown) => {
                        const choice = CHAT_WORKTREES.find(option => option.id === key);
                        if (choice) newChatDefaults.setWorktree(choice.id);
                    }}
                >
                    {option => <ListBoxItem id={option.id} text={option.label} />}
                </Select>
            </SettingsLayout.Row>
            {beforePrefix}
            <BranchPrefixRow />
            {children}
        </SettingsLayout.Card>
    );
});
