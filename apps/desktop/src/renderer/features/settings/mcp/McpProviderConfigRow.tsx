import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';

import { PathText } from '../../../shared/PathText';
import { ProviderIcon } from '../providers/ProviderIcon';
import styles from './McpProviderConfigRow.module.css';

import type { McpProviderConfig } from '@clowdy/protocol';

export interface McpProviderConfigRowProps {
    config: McpProviderConfig;
    canOpen: boolean;
    isPending: boolean;
    onOpen: () => void;
    onCopy: () => void;
}

/** One provider's native MCP config file with an action to open or create it. */
export function McpProviderConfigRow({ config, canOpen, isPending, onOpen, onCopy }: McpProviderConfigRowProps) {
    const label = canOpen ? (config.exists ? 'Open' : 'Create & open') : 'Copy path';

    return (
        <SettingsLayout.Block as="li" className={styles.row}>
            <span className={styles.icon}>
                <ProviderIcon agentId={config.providerId} size={18} />
            </span>

            <div className={styles.body}>
                <div className={styles.titleLine}>
                    <Text variant="sm" weight="medium" truncate>
                        {config.providerName}
                    </Text>
                </div>
                <Text as="span" variant="xs" className={styles.source}>
                    <Button
                        variant="inline"
                        color="secondary"
                        truncate
                        isPending={isPending}
                        spinnerPlacement="end"
                        className={styles.pathButton}
                        contentClassName={styles.pathContent}
                        aria-label={`${label} ${config.providerName} config`}
                        onPress={canOpen ? onOpen : onCopy}
                    >
                        <PathText path={config.path} variant="xs" color="inherit" className={styles.pathText} />
                    </Button>
                </Text>
            </div>

            {config.serverNames && config.serverNames.length > 0 ? (
                <div className={styles.servers}>
                    {config.serverNames.map(name => (
                        <Chip key={name} size="xs" tone="neutral">
                            {name}
                        </Chip>
                    ))}
                </div>
            ) : (
                <Text variant="xs" color="secondary" whitespace="nowrap">
                    No MCPs
                </Text>
            )}
        </SettingsLayout.Block>
    );
}
