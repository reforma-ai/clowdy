import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';

import { PathText } from '../../../shared/PathText';
import { ProviderIcon } from '../providers/ProviderIcon';
import styles from './McpProviderConfigRow.module.css';

import type { McpProviderConfig } from '@clowdy/protocol';

export interface McpProviderConfigRowProps {
    config: McpProviderConfig;
    showFolder?: boolean;
    canOpen: boolean;
    isPending: boolean;
    onOpen: () => void;
    onCopy: () => void;
}

/** One provider's native MCP config file with an action to open or create it. */
export function McpProviderConfigRow({
    config,
    showFolder,
    canOpen,
    isPending,
    onOpen,
    onCopy,
}: McpProviderConfigRowProps) {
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
                {config.description && (
                    <Text variant="xs" color="secondary">
                        {config.description}
                    </Text>
                )}
                {showFolder && config.folderPath && (
                    <Text variant="xs" color="secondary" className={styles.folder}>
                        Folder: {config.folderPath}
                    </Text>
                )}
                <span className={styles.source}>
                    <PathText path={config.path} variant="xs" color="secondary" />
                </span>
            </div>

            <div className={styles.side}>
                <Button
                    variant={config.exists ? 'bordered' : 'ghost'}
                    size="sm"
                    isPending={isPending}
                    aria-label={`${label} ${config.providerName} config`}
                    onPress={canOpen ? onOpen : onCopy}
                >
                    {label}
                </Button>
            </div>
        </SettingsLayout.Block>
    );
}
