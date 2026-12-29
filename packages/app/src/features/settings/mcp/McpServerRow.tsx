import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { GridListItem, RowControls } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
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
    onEdit?: () => void;
    onRemove?: () => void;
    onAccess?: () => void;
    onShare?: () => void;
    sharedLabel?: string;
    accessLabel?: string;
    canUse?: boolean;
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
    onAccess,
    onShare,
    sharedLabel,
    accessLabel,
    canUse = true,
}: McpServerRowProps) {
    const isStdio = server.transport === 'stdio';
    const envCount = isStdio ? (server.shared?.envKeys?.length ?? Object.keys(server.env ?? {}).length) : 0;
    const hasBearerToken =
        !isStdio &&
        Boolean(
            server.shared?.hasBearerToken ||
                server.shared?.headerNames?.some(name => name.toLowerCase() === 'authorization') ||
                bearerAuthorization(server.headers)
        );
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
        <GridListItem id={server.id} textValue={server.name}>
            <Slot slot="label" as="div">
                <SettingsLayout.Block className={styles.row} data-off={!server.enabled || undefined}>
                    <div className={styles.body}>
                        <div className={styles.titleLine}>
                            <Text variant="sm" weight="medium" truncate className={styles.name}>
                                {server.name}
                            </Text>
                            {sharedLabel && <Chip size="xs">{sharedLabel}</Chip>}
                            {accessLabel && <Chip size="xs">{accessLabel}</Chip>}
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

                    <RowControls className={styles.side}>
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
                                        {onAccess && (
                                            <Button variant="filled" size="sm" onPress={onAccess}>
                                                {m.org_devices_access()}
                                            </Button>
                                        )}
                                        {onShare && (
                                            <Button variant="filled" size="sm" onPress={onShare}>
                                                {m.org_mcp_share()}
                                            </Button>
                                        )}
                                        {onEdit && (
                                            <Button
                                                variant="ghost"
                                                size="sm"
                                                isDisabled={isPending}
                                                onPress={onEdit}
                                                aria-label={m.desktop_edit_name({ name: server.name })}
                                            >
                                                {m.desktop_settings_copy_edit()}
                                            </Button>
                                        )}
                                        {onRemove && (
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
                                        )}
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
                        {!server.sourceFile && canUse && (
                            <Switch
                                size="sm"
                                isSelected={server.shared?.accountEnabled ?? server.enabled}
                                isPending={isPending}
                                aria-label={
                                    server.shared
                                        ? `${m.org_mcp_use_account()}: ${server.name}`
                                        : m.desktop_use_computer({ name: server.name })
                                }
                                onChange={onToggle}
                            />
                        )}
                    </RowControls>
                </SettingsLayout.Block>
            </Slot>
        </GridListItem>
    );
}
