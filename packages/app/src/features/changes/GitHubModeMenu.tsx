import { MenuHeader, MenuItem, MenuSection } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import styles from './RemoteMenu.module.css';

import type { GitHubAccessController } from '../../shared/GitHubRepositoryAccess';

/** The repository access modes stay in the same menu as the actions that use them. */
export function GitHubModeMenu({ controller, disabled }: { controller: GitHubAccessController; disabled: boolean }) {
    const { access, loading, error, switching, switchMode } = controller;
    const repository = access && 'owner' in access ? access : undefined;
    const mode = switching ?? repository?.mode;
    const locked = disabled || !repository || switching !== undefined;

    return (
        <MenuSection
            className={styles.githubAccess}
            aria-label={m.desktop_workspace_github_access()}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={mode ? [mode] : []}
            onSelectionChange={keys => {
                const next = keys === 'all' ? undefined : [...keys][0];
                if (repository && !locked && next !== mode && (next === 'native' || next === 'app'))
                    void switchMode(repository, next);
            }}
        >
            <MenuHeader className={styles.githubHeader}>
                <span className={styles.githubTitle}>GitHub</span>
                <span className={styles.githubAccessLabel}>{m.desktop_git_access_label()}</span>
                {(error || switching || (loading && !repository)) && (
                    <Text
                        className={styles.githubAccessStatus}
                        color={error ? 'danger' : 'secondary'}
                        variant="xs"
                        wrap="anywhere"
                        role={error ? 'alert' : 'status'}
                    >
                        {error || (switching ? m.desktop_settings_delegation_saving() : m.desktop_workspace_loading())}
                    </Text>
                )}
            </MenuHeader>
            <MenuItem
                id="native"
                className={styles.githubAccessMode}
                text="CLI"
                aria-label="GitHub CLI"
                isDisabled={locked}
                shouldCloseOnSelect={false}
            />
            <MenuItem
                id="app"
                className={styles.githubAccessMode}
                text="App"
                aria-label="GitHub App"
                isDisabled={locked}
                shouldCloseOnSelect={false}
            />
        </MenuSection>
    );
}
