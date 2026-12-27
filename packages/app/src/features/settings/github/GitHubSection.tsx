import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../../stores';
import { daemonGitHub, useTargetTransport } from '../../../stores/daemonScope';
import { ReadFailed } from '../ReadFailed';
import { GitHubAppConnection } from './GitHubAppConnection';
import { GitHubCard } from './GitHubCard';
import { GitHubToolLoadingCard } from './ToolCard';
import { useGitHubCommands } from './useGitHubCommands';

export const GitHubCards = observer(function GitHubCards() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const github = daemonGitHub(root, transport);
    const commands = useGitHubCommands();
    const { setup, status, error } = github;

    useEffect(() => {
        const read = () => void github.refresh();

        read();
        window.addEventListener('focus', read);

        return () => window.removeEventListener('focus', read);
    }, [github]);

    return (
        <>
            {status === 'failed' && (
                <ReadFailed
                    message={m.desktop_github_could_not_be_checked_error({ error })}
                    onRetry={() => void github.refresh()}
                />
            )}
            {!setup && status !== 'failed' && <GitHubToolLoadingCard />}
            {setup && <GitHubCard setup={setup} commands={commands} />}
            <SettingsLayout.Card aria-label="Clowdy GitHub App">
                <GitHubAppConnection transport={transport} settings onChanged={() => void github.refresh()} />
            </SettingsLayout.Card>
        </>
    );
});

/**
 * Settings > Source control > GitHub: one CLI card handles Git and GitHub CLI setup. Under it, the optional Clowdy GitHub App, which only repositories switched to it in their folder's settings
 * or the Changes tab use. The page reads the setup when it opens, when the window gets the focus back (a program installed in a terminal shows up) and when the daemon says it changed.
 */
export function GitHubSection() {
    return (
        <SettingsLayout.Section title="GitHub" searchId="source-control.github">
            <GitHubCards />
        </SettingsLayout.Section>
    );
}
