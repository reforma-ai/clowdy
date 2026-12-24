import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as localizedMessages from '@clowdy/i18n/messages';

import { ProviderIcon } from '../providers/ProviderIcon';
import { ConfigPathLink } from './ConfigPathLink';
import styles from './McpProviderConfigRow.module.css';

import type { McpProviderConfig } from '@clowdy/protocol';

export interface McpProviderConfigRowProps {
    config: McpProviderConfig;
    canOpen: boolean;
    isPending: boolean;
    onOpen: () => void;
    onCopy: () => void;
}

/** One provider's native MCP config file with its clickable path link and configured servers. */
export function McpProviderConfigRow({ config, canOpen, isPending, onOpen, onCopy }: McpProviderConfigRowProps) {
    const values = { provider: config.providerName };
    const label = canOpen
        ? config.exists
            ? localizedMessages.desktop_settings_mcp_open_provider_config(values)
            : localizedMessages.desktop_settings_mcp_create_provider_config(values)
        : localizedMessages.desktop_settings_mcp_copy_provider_config_path(values);
    const servers = config.servers ?? [];
    const count = (
        <Text variant="xs" color="secondary" whitespace="nowrap">
            {localizedMessages.desktop_mcp_server_count({ count: servers.length })}
        </Text>
    );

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
                <ConfigPathLink
                    path={config.path}
                    label={label}
                    isPending={isPending}
                    onPress={canOpen ? onOpen : onCopy}
                />
            </div>

            {servers.length > 0 ? (
                <Tooltip
                    className={styles.serverTooltip}
                    nonInteractiveTrigger
                    content={
                        <ul className={styles.serverList}>
                            {servers.map(({ name }) => (
                                <li key={name}>{name}</li>
                            ))}
                        </ul>
                    }
                >
                    {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The count exposes the tooltip to keyboard users. */}
                    <span className={styles.serverCount} tabIndex={0}>
                        {count}
                    </span>
                </Tooltip>
            ) : (
                count
            )}
        </SettingsLayout.Block>
    );
}
