import { MenuItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { WorktreeFolder } from '@clowdy/icons/14';

import { worktreeLabel } from './workspaceChoice';

import type { MenuItemProps } from '@clowdy/components/List';
import type { GitWorktree } from '@clowdy/protocol';

interface WorktreeMenuItemProps extends Pick<MenuItemProps, 'id' | 'shouldCloseOnSelect'> {
    worktree: GitWorktree;
    name?: string;
    chatCount: number;
}

/** The same destination row for starting a chat and for moving one. */
export function WorktreeMenuItem({ worktree, name, chatCount, ...props }: WorktreeMenuItemProps) {
    const branch = worktreeLabel(worktree);
    const alias = name && name !== branch ? name : undefined;
    const description = chatCount > 0 ? m.desktop_settings_worktree_chat_count({ count: chatCount }) : undefined;

    return (
        <MenuItem
            {...props}
            stacked={description !== undefined}
            data-align="center"
            data-worktree=""
            icon={<WorktreeFolder aria-hidden="true" />}
            textValue={alias ? `${alias} (${branch})` : branch}
            description={description}
        >
            {alias ? (
                <Text slot="label">
                    {alias} <Text color="secondary">({branch})</Text>
                </Text>
            ) : (
                branch
            )}
        </MenuItem>
    );
}
