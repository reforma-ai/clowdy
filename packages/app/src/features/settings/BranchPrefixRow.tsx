import { Input } from '@clowdy/components/Input';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Merge } from '@clowdy/icons/14';
import { branchPrefixProblem, DEFAULT_BRANCH_PREFIX } from '@clowdy/protocol';
import { useState } from 'react';

import { devicePreferences } from '../../stores/devicePreferences';
import { branchPrefix } from '../chats/branchPrefix';

/**
 * The branch prefix of a new worktree (Settings > Worktrees). A prefix the daemon would take is kept as it is typed; one it would refuse stays in the box with the
 * reason under it, and the last good one stays in force until it is fixed, so a chat never meets a refusal from here. An empty box is the default again.
 */
export function BranchPrefixRow() {
    // Saved as it is typed, so the draft is not dropped when the value changes, only when the box is left with a prefix the daemon takes.
    const [draft, setDraft] = useState<string>();
    const problem = draft === undefined ? undefined : branchPrefixProblem(draft);

    return (
        <SettingsLayout.Row
            searchId="worktrees.branch-prefix"
            icon={<Merge size={16} />}
            title={m.desktop_settings_extra_branch_prefix()}
            description={m.desktop_branches_of_new_worktrees_are_named_like_prefix_feature({
                prefix: branchPrefix.value,
            })}
            controlWidth
            footer={
                problem && (
                    <Text variant="sm" color="danger" role="alert">
                        {problem}
                    </Text>
                )
            }
        >
            <Input
                type="text"
                variant="bordered"
                size="sm"
                placeholder={DEFAULT_BRANCH_PREFIX}
                isInvalid={problem !== undefined}
                value={draft ?? branchPrefix.value}
                onChange={text => {
                    setDraft(text);
                    if (!branchPrefix.setValue(text)) devicePreferences.choose('branchPrefix', branchPrefix.value);
                }}
                onBlur={() => {
                    if (!problem) setDraft(undefined);
                }}
                onKeyDown={event => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                }}
            />
        </SettingsLayout.Row>
    );
}
