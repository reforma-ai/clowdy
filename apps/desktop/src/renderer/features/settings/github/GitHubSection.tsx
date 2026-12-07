import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { useRootStore } from '../../../stores';
import { ReadFailed } from '../ReadFailed';
import { GitHubAppConnection } from './GitHubAppConnection';
import styles from './GitHubSection.module.css';
import { gitLine } from './gitHubView';
import { ToolCard } from './ToolCard';
import { useGitHubCommands } from './useGitHubCommands';

/** Repository authorization management and Git installation on the daemon machine */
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
            <SettingsLayout.Card>
                <SettingsLayout.Block>
                    <GitHubAppConnection transport={transport} />
                </SettingsLayout.Block>
            </SettingsLayout.Card>
            {status === 'failed' && (
                <ReadFailed
                    message={`Git installation could not be checked. ${error}`}
                    onRetry={() => void github.refresh()}
                />
            )}
            {!setup && status !== 'failed' && (
                <SettingsLayout.Card>
                    <SettingsLayout.Block className={styles.loading} role="status">
                        <Spinner size="sm" aria-hidden="true" />
                        <Text variant="sm" color="secondary">
                            Checking Git installation
                        </Text>
                    </SettingsLayout.Block>
                </SettingsLayout.Card>
            )}
            {setup && (
                <div className={styles.cards}>
                    {!setup.git.installed && (
                        <ToolCard tool={setup.git} line={gitLine(setup.git)} commands={commands} />
                    )}
                </div>
            )}
        </SettingsLayout.Section>
    );
});
