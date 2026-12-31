import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';

import styles from './RemoteMenu.module.css';

import type { GitHubAccessController } from '../../shared/useGitHubRepositoryAccess';

/** How the repository is reached, GitHub CLI or the GitHub App: the same row in the GitHub menu and on the access card. */
export function GitHubModeRow({
    controller,
    disabled = false,
}: {
    controller: GitHubAccessController;
    disabled?: boolean;
}) {
    const { access, loading, switching, switchMode } = controller;
    const repository = access && 'owner' in access ? access : undefined;
    const mode = switching ?? repository?.mode;
    const locked = disabled || !repository;

    return (
        <div
            className={styles.githubAccessRow}
            aria-busy={(loading && !repository) || switching !== undefined || undefined}
        >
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
                    if (repository && !locked && !switching && next !== mode && (next === 'native' || next === 'app'))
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
    );
}

/** The repository access modes stay in the same submenu as the actions that use them. */
export function GitHubModeMenu({ controller, disabled }: { controller: GitHubAccessController; disabled: boolean }) {
    const { error, restricted } = controller;

    if (restricted) return null;

    return (
        <div className={styles.githubAccess}>
            <GitHubModeRow controller={controller} disabled={disabled} />
            {error && (
                <Text color="danger" variant="xs" wrap="anywhere" role="alert">
                    {error}
                </Text>
            )}
        </div>
    );
}
