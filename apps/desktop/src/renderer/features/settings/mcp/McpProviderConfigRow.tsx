import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';

import { ProviderIcon } from '../providers/ProviderIcon';
import { ConfigPathLink } from './ConfigPathLink';
import styles from './McpProviderConfigRow.module.css';

import type { McpProviderConfig, McpProviderServer } from '@clowdy/protocol';

export interface McpProviderConfigRowProps {
    config: McpProviderConfig;
    canOpen: boolean;
    isPending: boolean;
    onOpen: () => void;
    onCopy: () => void;
}

function shortServerMeta(server: McpProviderServer): string | undefined {
    if (server.transport === 'stdio' && server.detail) {
        return server.detail.split(/\s+/)[0]?.split(/[\\/]/).pop();
    }
    return server.transport;
}

function serverTooltip(server: McpProviderServer): string | undefined {
    if (server.transport && server.detail) return `${server.transport}: ${server.detail}`;
    return server.detail ?? server.transport;
}

/** One provider's native MCP config file with its clickable path link and configured servers. */
export function McpProviderConfigRow({ config, canOpen, isPending, onOpen, onCopy }: McpProviderConfigRowProps) {
    const values = { provider: config.providerName };
    const label = canOpen
        ? config.exists
            ? localizedMessages.desktop_settings_mcp_open_provider_config(values)
            : localizedMessages.desktop_settings_mcp_create_provider_config(values)
        : localizedMessages.desktop_settings_mcp_copy_provider_config_path(values);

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

            {config.servers && config.servers.length > 0 ? (
                <div className={styles.servers}>
                    {config.servers.map(server => {
                        const meta = shortServerMeta(server);
                        return (
                            <Chip key={server.name} size="xs" tone="neutral" tooltip={serverTooltip(server)}>
                                {server.name}
                                {meta && <span className={styles.serverMeta}>{` ${meta}`}</span>}
                            </Chip>
                        );
                    })}
                </div>
            ) : (
                <Text variant="xs" color="secondary" whitespace="nowrap">
                    {localizedMessages.desktop_mcp_empty()}
                </Text>
            )}
        </SettingsLayout.Block>
    );
}
