import { Box } from '@clowdy/components/Box';
import { Card } from '@clowdy/components/Card';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../../stores';
import { ReadFailed } from '../ReadFailed';
import { GitHubAppConnection } from './GitHubAppConnection';
import { GitHubCard } from './GitHubCard';
import styles from './GitHubSection.module.css';
import { gitLine } from './gitHubView';
import { ToolCard } from './ToolCard';
import { useGitHubCommands } from './useGitHubCommands';

/**
 * Settings > Source control > GitHub: what takes a clean machine to a working GitHub setup. One GitHub card, always shown (`gh` and who it is signed in as), and, only while Git is missing, a Git
 * card with its own Install before it. Git and `gh` serve every repository by default. Under them, the optional Clowdy GitHub App, which only repositories switched to it in their folder's settings
 * or the Changes tab use. The page reads the setup when it opens, when the window gets the focus back (a program installed in a terminal shows up) and when the daemon says it changed.
 */
export const GitHubSection = observer(function GitHubSection() {
    const { github, transport } = useRootStore();
    const commands = useGitHubCommands();
    const { setup, status, error } = github;

    useEffect(() => {
        const read = () => void github.refresh();

        read();
        window.addEventListener('focus', read);

        return () => window.removeEventListener('focus', read);
    }, [github]);

    return (
        <SettingsLayout.Section title="GitHub">
            {status === 'failed' && (
                <ReadFailed message={`GitHub could not be checked. ${error}`} onRetry={() => void github.refresh()} />
            )}
            {!setup && status !== 'failed' && (
                <SettingsLayout.Card>
                    <SettingsLayout.Block className={styles.loading} role="status">
                        <Spinner size="sm" aria-hidden="true" />
                        <Text variant="sm" color="secondary">
                            Looking for GitHub
                        </Text>
                    </SettingsLayout.Block>
                </SettingsLayout.Card>
            )}
            {setup && (
                <div className={styles.cards}>
                    {!setup.git.installed && (
                        <ToolCard tool={setup.git} line={gitLine(setup.git)} commands={commands} />
                    )}
                    <GitHubCard setup={setup} commands={commands} />
                </div>
            )}
            <Card variant="bordered" size="sm" padding="md" aria-label="Clowdy GitHub App">
                <Box gap="sm">
                    <Text variant="sm" weight="medium">
                        Clowdy GitHub App
                    </Text>
                    <Text variant="xs" color="secondary">
                        Optional. A repository uses it only after you switch that repository to the app, and then Clowdy
                        reaches it only through the app.
                    </Text>
                    <GitHubAppConnection transport={transport} />
                </Box>
            </Card>
        </SettingsLayout.Section>
    );
});
