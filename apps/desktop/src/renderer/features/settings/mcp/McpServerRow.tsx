import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Check, Trash } from '@clowdy/icons/14';

import { formatCommandLine } from '../providers/commandLine';
import { bearerAuthorization } from './bearerAuthorization';
import styles from './McpServerRow.module.css';

import type { McpServerEntry } from '@clowdy/protocol';

export interface McpServerRowProps {
    server: McpServerEntry;
    isPending: boolean;
    canOpen?: boolean;
    onToggle: (enabled: boolean) => void;
    onEdit: () => void;
    onRemove: () => void;
    onOpenSource?: () => void;
}

function serverSummary(server: McpServerEntry): string {
    if (server.transport === 'stdio') {
        return formatCommandLine(server.command ?? '', server.args ?? []);
    }
    return server.url ?? '';
}

/** One Clowdy-managed MCP server row with edit, remove, and enable switch (or Open for `.clowdy/.mcp.json`). */
export function McpServerRow({
    server,
    isPending,
    canOpen = true,
    onToggle,
    onEdit,
    onRemove,
    onOpenSource,
}: McpServerRowProps) {
    const isLocal = server.transport === 'stdio';
    const envCount = isLocal ? Object.keys(server.env ?? {}).length : 0;
    const hasBearerToken = !isLocal && Boolean(bearerAuthorization(server.headers));
    const sourceLabel = server.sourceFile
        ? server.folderName
            ? `${server.folderName}/.clowdy/.mcp.json`
            : '.clowdy/.mcp.json'
        : undefined;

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
                    {sourceLabel && (
                        <Text variant="xs" color="secondary" whitespace="nowrap">
                            {sourceLabel}
                        </Text>
                    )}
                </div>
                <Text variant="sm" color="secondary" className={styles.summary}>
                    {serverSummary(server)}
                </Text>
            </div>

            <div className={styles.side}>
                {server.sourceFile ? (
                    <Button
                        variant="bordered"
                        size="sm"
                        onPress={onOpenSource}
                        aria-label={`${canOpen ? 'Open' : 'Copy'} ${sourceLabel}`}
                    >
                        {canOpen ? 'Open' : 'Copy path'}
                    </Button>
                ) : (
                    <>
                        <div className={styles.hoverActions}>
                            <Button
                                variant="ghost"
                                size="sm"
                                isDisabled={isPending}
                                onPress={onEdit}
                                aria-label={`Edit ${server.name}`}
                            >
                                Edit
                            </Button>
                            <ConfirmButton
                                variant="filling"
                                color="danger"
                                confirmVariant="filled"
                                confirmColor="danger"
                                confirmLabel={<Check aria-hidden="true" />}
                                size="sm"
                                iconOnly
                                tooltip="Remove"
                                isDisabled={isPending}
                                onConfirm={onRemove}
                                aria-label={`Remove ${server.name}`}
                            >
                                <Trash aria-hidden="true" />
                            </ConfirmButton>
                        </div>
                        <Switch
                            size="sm"
                            isSelected={server.enabled}
                            isPending={isPending}
                            aria-label={`Use ${server.name}`}
                            onChange={onToggle}
                        />
                    </>
                )}
            </div>
        </SettingsLayout.Block>
    );
}
