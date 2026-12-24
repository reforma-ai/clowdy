import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';

import styles from './RemoteMenu.module.css';

import type { GitHubAccessController } from '../../shared/GitHubRepositoryAccess';

/** The repository access modes stay in the same submenu as the actions that use them. */
export function GitHubModeMenu({ controller, disabled }: { controller: GitHubAccessController; disabled: boolean }) {
    const { access, loading, error, switching, switchMode } = controller;
    const repository = access && 'owner' in access ? access : undefined;
    const mode = switching ?? repository?.mode;
    const locked = disabled || !repository;

    return (
        <div className={styles.githubAccess}>
            <Text variant="xs" weight="medium" color="secondary">
                GitHub
            </Text>
            <div className={styles.githubAccessRow} aria-busy={switching !== undefined || undefined}>
                <Text variant="xs" color="secondary">
                    {m.desktop_git_access_label()}
                </Text>
                <ToggleButtonGroup
                    aria-label={m.desktop_workspace_github_access()}
                    size="xs"
                    selectedKeys={mode ? [mode] : []}
                    isDisabled={locked}
                    onSelectionChange={keys => {
                        const next = [...keys][0];
                        if (
                            repository &&
                            !locked &&
                            !switching &&
                            next !== mode &&
                            (next === 'native' || next === 'app')
                        )
                            void switchMode(repository, next);
                    }}
                >
                    <ToggleButtonGroupItem value="native" aria-label="GitHub CLI">
                        CLI
                    </ToggleButtonGroupItem>
                    <ToggleButtonGroupItem value="app" aria-label="GitHub App">
                        App
                    </ToggleButtonGroupItem>
                </ToggleButtonGroup>
            </div>
            {(error || switching || (loading && !repository)) && (
                <Text
                    color={error ? 'danger' : 'secondary'}
                    variant="xs"
                    wrap="anywhere"
                    role={error ? 'alert' : 'status'}
                >
                    {error || (switching ? m.desktop_settings_delegation_saving() : m.desktop_workspace_loading())}
                </Text>
            )}
        </div>
    );
}
