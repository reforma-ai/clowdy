import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { inlineLink, Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Trash } from '@clowdy/icons/14';

import { formatCommandLine } from '../providers/commandLine';
import { bearerAuthorization } from './bearerAuthorization';
import styles from './McpServerRow.module.css';

import type { McpServerAuthState, McpServerEntry } from '@clowdy/protocol';

export interface McpServerRowProps {
    server: McpServerEntry;
    isPending: boolean;
    isAuthPending?: boolean;
    canOpen?: boolean;
    onToggle: (enabled: boolean) => void;
    onEdit: () => void;
    onRemove: () => void;
    onSignIn?: () => void;
    onSignOut?: () => void;
    onProbe?: () => void;
    onOpenSource?: () => void;
}

function serverSummary(server: McpServerEntry): string {
    if (server.transport === 'stdio') {
        return formatCommandLine(server.command ?? '', server.args ?? []);
    }
    return server.url ?? '';
}

function authBadge(auth: McpServerAuthState | undefined): { label: string; tone: ChipTone } | undefined {
    if (!auth || auth.status === 'none') return undefined;
    switch (auth.status) {
        case 'checking':
            return { label: m.desktop_settings_checking(), tone: 'neutral' };
        case 'unauthorized':
            return { label: m.desktop_settings_mcp_requires_auth(), tone: 'warning' };
        case 'authorized':
            return { label: m.desktop_settings_mcp_signed_in(), tone: 'success' };
        case 'error':
            return { label: m.desktop_settings_mcp_auth_error(), tone: 'danger' };
    }
}

/** One Clowdy-managed MCP server row with OAuth status/actions, edit, remove, and enable switch (or Open for `.clowdy/.mcp.json`). */
export function McpServerRow({
    server,
    isPending,
    isAuthPending = false,
    canOpen = true,
    onToggle,
    onEdit,
    onRemove,
    onSignIn,
    onSignOut,
    onProbe,
    onOpenSource,
}: McpServerRowProps) {
    const isLocal = server.transport === 'stdio';
    const envCount = isLocal ? Object.keys(server.env ?? {}).length : 0;
    const hasBearerToken = !isLocal && Boolean(bearerAuthorization(server.headers));
    const badge = hasBearerToken
        ? { label: m.desktop_settings_mcp_auth_badge(), tone: 'neutral' as const }
        : authBadge(server.auth);
    const sourceLabel = server.sourceFile
        ? server.folderName
            ? `${server.folderName}/.clowdy/.mcp.json`
            : '.clowdy/.mcp.json'
        : undefined;
    const showSignIn = !hasBearerToken && server.auth?.status === 'unauthorized' && Boolean(onSignIn);
    const showSignOut = !hasBearerToken && server.auth?.status === 'authorized' && Boolean(onSignOut);

    return (
        <SettingsLayout.Block as="li" className={styles.row} data-off={!server.enabled || undefined}>
            <div className={styles.body}>
                <div className={styles.titleLine}>
                    <Text variant="sm" weight="medium" truncate className={styles.name}>
                        {server.name}
                    </Text>
                    {badge && (
                        <Chip size="xs" tone={badge.tone}>
                            {badge.label}
                        </Chip>
                    )}
                    {envCount > 0 && (
                        <Text variant="xs" color="secondary" whitespace="nowrap">
                            {m.desktop_settings_mcp_env_count({ count: envCount })}
                        </Text>
                    )}
                    {sourceLabel && (
                        <Text as="span" variant="xs">
                            <Button
                                variant="inline"
                                color="secondary"
                                className={inlineLink}
                                onPress={onOpenSource}
                                aria-label={`${canOpen ? 'Open' : 'Copy'} ${sourceLabel}`}
                            >
                                {sourceLabel}
                            </Button>
                        </Text>
                    )}
                </div>
                <Text variant="sm" color="secondary" className={styles.summary}>
                    {serverSummary(server)}
                </Text>
                {server.auth?.status === 'error' && server.auth.detail && (
                    <Text variant="xs" color="danger" className={styles.summary}>
                        {server.auth.detail}
                    </Text>
                )}
            </div>

            <div className={styles.side}>
                {(!server.sourceFile || showSignIn || showSignOut) && (
                    <SettingsLayout.RowActions alwaysVisible={showSignIn}>
                        {showSignIn && (
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                isPending={isAuthPending}
                                isDisabled={isPending}
                                onPress={onSignIn}
                                aria-label={m.desktop_settings_mcp_sign_in_name({ name: server.name })}
                            >
                                {m.desktop_settings_mcp_sign_in()}
                            </Button>
                        )}
                        {showSignOut && (
                            <Button
                                variant="ghost"
                                size="sm"
                                isPending={isAuthPending}
                                isDisabled={isPending}
                                onPress={onSignOut}
                                aria-label={m.desktop_settings_mcp_sign_out_name({ name: server.name })}
                            >
                                {m.desktop_settings_mcp_sign_out()}
                            </Button>
                        )}
                        {!server.sourceFile && (
                            <>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    isDisabled={isPending}
                                    onPress={onEdit}
                                    aria-label={m.desktop_edit_name({ name: server.name })}
                                >
                                    {m.desktop_settings_copy_edit()}
                                </Button>
                                <Button
                                    variant="filling"
                                    color="danger"
                                    size="sm"
                                    iconOnly
                                    tooltip={m.common_remove()}
                                    isDisabled={isPending}
                                    onPress={onRemove}
                                    aria-label={m.desktop_remove_named_action({ name: server.name })}
                                >
                                    <Trash aria-hidden="true" />
                                </Button>
                            </>
                        )}
                    </SettingsLayout.RowActions>
                )}
                {!hasBearerToken && server.auth?.status === 'error' && onProbe && (
                    <Button
                        variant="bordered"
                        color="secondary"
                        size="sm"
                        isPending={isAuthPending}
                        isDisabled={isPending}
                        onPress={onProbe}
                    >
                        {m.desktop_settings_mcp_check_auth()}
                    </Button>
                )}
                {!server.sourceFile && (
                    <Switch
                        size="sm"
                        isSelected={server.enabled}
                        isPending={isPending}
                        aria-label={m.desktop_use_computer({ name: server.name })}
                        onChange={onToggle}
                    />
                )}
            </div>
        </SettingsLayout.Block>
    );
}
