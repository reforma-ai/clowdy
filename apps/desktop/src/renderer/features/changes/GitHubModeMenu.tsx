import { Menu, MenuItem, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Check, ChevronRight } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import type { GitHubAccessController } from '../../shared/GitHubRepositoryAccess';

const LABELS = { native: 'GitHub CLI', app: 'GitHub App' } as const;

/** The repository's access method is a source control action, not a folder property. */
export function GitHubModeMenu({ controller, disabled }: { controller: GitHubAccessController; disabled: boolean }) {
    const { access, error, switching, switchMode } = controller;
    const repository = access && 'owner' in access ? access : undefined;
    const mode = repository?.mode;

    return (
        <SubmenuTrigger>
            <MenuItem
                id="github-access"
                icon={<Github size={14} aria-hidden="true" />}
                text={m.desktop_workspace_github_access()}
                preserveLabel
                isDisabled={disabled || !repository || switching !== undefined}
                endAffix={
                    <>
                        <Text variant="xs" color="secondary" truncate title={error || undefined}>
                            {mode
                                ? LABELS[mode]
                                : error
                                  ? m.desktop_workspace_unavailable()
                                  : m.desktop_workspace_loading()}
                        </Text>
                        <ChevronRight />
                    </>
                }
            />
            <Popover spacing="xs" width={180}>
                <Menu
                    aria-label={m.desktop_workspace_github_access()}
                    size="sm"
                    selectionMode="single"
                    disallowEmptySelection
                    selectedKeys={mode ? [mode] : []}
                    onSelectionChange={keys => {
                        const next = keys === 'all' ? undefined : [...keys][0];
                        if (repository && next !== mode && (next === 'native' || next === 'app'))
                            void switchMode(repository, next);
                    }}
                >
                    <MenuItem id="native" text={LABELS.native} endAffix={mode === 'native' ? <Check /> : undefined} />
                    <MenuItem id="app" text={LABELS.app} endAffix={mode === 'app' ? <Check /> : undefined} />
                </Menu>
            </Popover>
        </SubmenuTrigger>
    );
}
