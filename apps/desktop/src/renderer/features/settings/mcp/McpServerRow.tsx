import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';

import { formatCommandLine } from '../providers/commandLine';
import { bearerAuthorization } from './bearerAuthorization';
import styles from './McpServerRow.module.css';

import type { McpServerEntry } from '@clowdy/protocol';

export interface McpServerRowProps {
    server: McpServerEntry;
    isPending: boolean;
    onToggle: (enabled: boolean) => void;
    onEdit: () => void;
    onRemove: () => void;
}

function serverSummary(server: McpServerEntry): string {
    if (server.transport === 'stdio') {
        return formatCommandLine(server.command ?? '', server.args ?? []);
    }
    return server.url ?? '';
}

/** One Clowdy-managed MCP server row with edit, remove, and enable switch. */
export function McpServerRow({ server, isPending, onToggle, onEdit, onRemove }: McpServerRowProps) {
    const isLocal = server.transport === 'stdio';
    const envCount = isLocal ? Object.keys(server.env ?? {}).length : 0;
    const hasBearerToken = !isLocal && Boolean(bearerAuthorization(server.headers));

    return (
        <SettingsLayout.Block as="li" className={styles.row} data-off={!server.enabled || undefined}>
            <div className={styles.body}>
                <div className={styles.titleLine}>
                    <Text variant="sm" weight="medium" truncate className={styles.name}>
                        {server.name}
                    </Text>
                    <Chip size="xs" tone="neutral">
                        {hasBearerToken ? `${server.transport} + auth` : server.transport}
                    </Chip>
                    {envCount > 0 && (
                        <Text variant="xs" color="secondary" whitespace="nowrap">
                            {envCount} {envCount === 1 ? 'env variable' : 'env variables'}
                        </Text>
                    )}
                </div>
                <Text variant="sm" color="secondary" className={styles.summary}>
                    {serverSummary(server)}
                </Text>
            </div>

            <div className={styles.side}>
                <Button
                    variant="ghost"
                    size="xs"
                    isDisabled={isPending}
                    onPress={onEdit}
                    aria-label={`Edit ${server.name}`}
                >
                    Edit
                </Button>
                <ConfirmButton
                    variant="ghost"
                    color="danger"
                    size="xs"
                    isDisabled={isPending}
                    onConfirm={onRemove}
                    aria-label={`Remove ${server.name}`}
                >
                    Remove
                </ConfirmButton>
                <Switch
                    size="sm"
                    isSelected={server.enabled}
                    isPending={isPending}
                    aria-label={`Use ${server.name}`}
                    onChange={onToggle}
                />
            </div>
        </SettingsLayout.Block>
    );
}
