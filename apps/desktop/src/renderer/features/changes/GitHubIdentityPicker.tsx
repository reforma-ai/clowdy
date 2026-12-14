import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Check } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import { ChipTrigger } from '../agents/ChipTrigger';
import { IDENTITY_LABELS, TEAM_OPERATION_LABELS } from './gitHubIdentityRules';

import type { GitHubIdentity } from './gitHubIdentity';

/** What the team choice says it can do in the repository: the operations its grant allows. */
function teamGrantWords(identity: GitHubIdentity): string {
    const granted = identity.teamOperations.filter(operation => !operation.reason);
    const words = granted.map(({ operation }) => TEAM_OPERATION_LABELS[operation]).join(', ');
    return m.desktop_git_github_grant_summary({
        repository: identity.repository ?? '',
        operations: words || m.desktop_git_github_grant_empty(),
    });
}

/**
 * Which GitHub identity a chat of a Space uses for Fetch, Push and pull requests: this computer's own account (Git and `gh`, the machine owner's only) or the
 * team's GitHub App for the chat's repository. A choice that cannot be used shows why; a chosen one that stopped being allowed stays chosen, and the actions say why.
 */
export function GitHubIdentityPicker({ identity }: { identity: GitHubIdentity }) {
    const { selected, options, gate } = identity;
    const label = selected ? IDENTITY_LABELS[selected] : m.desktop_git_github_identity_choose();
    const reasonOf = (id: 'personal' | 'team') => options.find(option => option.id === id)?.disabledReason;
    const reason = gate?.kind === 'blocked' && (
        <Text variant="xs" color={selected === null ? 'secondary' : 'warning'} role="note">
            {gate.reason}
        </Text>
    );

    // Until the chat's folder is known to be a GitHub repository (or on the local backend, which has no team GitHub App),
    // there is no team-vs-personal choice to pick — only show a blocking reason if something failed.
    if (identity.applies !== true || (identity.connection?.kind === 'local' && !identity.picked)) {
        return reason || null;
    }

    return (
        <>
            <MenuTrigger>
                <ChipTrigger
                    icon={<Github size={14} aria-hidden="true" />}
                    lead="GitHub"
                    label={label}
                    aria-label={m.desktop_git_github_identity_named({ label })}
                    missing={gate?.kind === 'blocked' && selected !== null}
                />
                <Popover placement="bottom start" spacing="xs" width={280}>
                    <Menu
                        aria-label={m.desktop_workspace_github_identity()}
                        size="md"
                        selectionMode="single"
                        selectedKeys={selected ? [selected] : []}
                        onSelectionChange={keys => {
                            const next = keys === 'all' ? undefined : [...keys][0];
                            if (next === 'personal' || next === 'team') identity.select(next);
                        }}
                    >
                        <MenuItem
                            id="personal"
                            text={IDENTITY_LABELS.personal}
                            description={reasonOf('personal') ?? m.desktop_git_github_identity_local()}
                            stacked
                            isDisabled={reasonOf('personal') !== undefined}
                            endAffix={selected === 'personal' ? <Check aria-hidden="true" /> : undefined}
                        />
                        <MenuItem
                            id="team"
                            text={IDENTITY_LABELS.team}
                            description={reasonOf('team') ?? teamGrantWords(identity)}
                            stacked
                            isDisabled={reasonOf('team') !== undefined}
                            endAffix={selected === 'team' ? <Check aria-hidden="true" /> : undefined}
                        />
                    </Menu>
                </Popover>
            </MenuTrigger>
            {reason}
        </>
    );
}
