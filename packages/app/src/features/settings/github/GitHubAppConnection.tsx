import { Avatar } from '@clowdy/components/Avatar';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { CopyButton, copyWithFeedback } from '@clowdy/components/CopyButton';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Github } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { watchGitHubChanges } from '../../../shared/watchGitHubChanges';
import { gitAvatarsOf } from '../../changes/gitAvatars';
import providerStyles from '../providers/ProviderCard.module.css';
import styles from './GitHubAppConnection.module.css';

import type { GitHubAppStatus } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

const CLOWDY_APP_AVATAR_EMAIL = 'noreply@clowdy.app';

function ClowdyAppMark() {
    return (
        <svg viewBox="0 0 1024 1024" width="100%" height="100%" fill="none" aria-hidden="true">
            <rect width="1024" height="1024" fill="#F0ECE8" />
            <path
                d="M221.867 512C221.867 430.238 242.344 358.256 293.473 307.127C344.602 255.998 416.584 235.52 498.347 235.52H696.32C728.367 235.52 754.347 261.499 754.347 293.547C754.347 325.594 728.367 351.573 696.32 351.573H498.347C434.473 351.573 397.229 367.505 375.54 389.193C353.851 410.882 337.92 448.127 337.92 512C337.92 575.873 353.851 613.118 375.54 634.807C397.229 656.495 434.473 672.427 498.347 672.427H696.32C728.367 672.427 754.347 698.406 754.347 730.453C754.347 762.501 728.367 788.48 696.32 788.48H498.347C416.584 788.48 344.602 768.003 293.473 716.873C242.344 665.744 221.867 593.762 221.867 512Z"
                fill="#1B1C1D"
            />
            <path
                d="M714.114 483.037L670.67 439.592C654.674 423.596 628.739 423.596 612.743 439.592L569.299 483.037C553.303 499.033 553.303 524.967 569.299 540.963L612.743 584.408C628.739 600.404 654.674 600.404 670.67 584.408L714.114 540.963C730.11 524.967 730.11 499.033 714.114 483.037Z"
                fill="#D97348"
            />
        </svg>
    );
}

/** Connection controls shared by Settings and contextual repository access requests */
export const GitHubAppConnection = observer(function GitHubAppConnection({
    transport,
    onChanged,
    compact = false,
    settings = false,
}: {
    transport: Transport;
    onChanged?: () => void;
    compact?: boolean;
    settings?: boolean;
}) {
    const [status, setStatus] = useState<GitHubAppStatus>();
    const [checking, setChecking] = useState(true);
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const generation = useRef(0);
    const lastConnected = useRef<boolean | undefined>(undefined);
    const changed = useRef(onChanged);
    changed.current = onChanged;
    const refresh = useCallback(async () => {
        const request = ++generation.current;
        setChecking(true);
        try {
            const result = await transport.getGitHubAppStatus();
            if (request !== generation.current) return;
            setStatus(result);
            setError('');
            if (lastConnected.current !== undefined && lastConnected.current !== result.connected) changed.current?.();
            lastConnected.current = result.connected;
        } catch (failure) {
            if (request === generation.current) setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            if (request === generation.current) setChecking(false);
        }
    }, [transport]);

    useEffect(() => {
        const focus = () => void refresh();
        window.addEventListener('focus', focus);
        const unsubscribe = watchGitHubChanges(transport, focus);
        return () => {
            ++generation.current;
            window.removeEventListener('focus', focus);
            unsubscribe();
        };
    }, [refresh, transport]);

    const send = async (command: () => Promise<unknown>) => {
        if (pending) return;
        setPending(true);
        try {
            await command();
            await refresh();
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            setPending(false);
        }
    };

    const connecting = pending || status?.authorizing;
    const actions = status && !status.authorization && (
        <Box direction="row" gap="sm" wrap>
            {!status.connected && (
                <Button
                    size={settings ? 'sm' : 'xs'}
                    variant="bordered"
                    color="secondary"
                    isPending={connecting}
                    spinnerPlacement="start"
                    onPress={() => void send(() => transport.startGitHubAppAuthorization())}
                >
                    {!connecting && <Github size={14} aria-hidden="true" />}
                    {m.desktop_settings_github_app_connect()}
                </Button>
            )}
            {status.connected && compact && !error && (
                <Button size="xs" variant="bordered" isDisabled={checking} onPress={onChanged}>
                    {m.desktop_try_again()}
                </Button>
            )}
            {status.connected && !compact && (
                <>
                    <Button
                        size={settings ? 'sm' : 'xs'}
                        variant="bordered"
                        href={status.installUrl}
                        aria-label={m.desktop_settings_github_app_access()}
                    >
                        {settings
                            ? m.desktop_settings_github_app_access_short()
                            : m.desktop_settings_github_app_access()}
                    </Button>
                    <Button
                        size={settings ? 'sm' : 'xs'}
                        variant={settings ? 'bordered' : 'ghost'}
                        aria-label={m.desktop_settings_github_app_disconnect()}
                        isPending={pending}
                        onPress={() =>
                            void send(async () => {
                                await transport.disconnectGitHubApp();
                            })
                        }
                    >
                        {settings
                            ? m.desktop_settings_github_app_disconnect_short()
                            : m.desktop_settings_github_app_disconnect()}
                    </Button>
                </>
            )}
        </Box>
    );

    const details = (
        <Box gap="sm">
            {!settings && !status && !error && (
                <Text role="status" variant="sm">
                    {m.desktop_settings_github_app_checking()}
                </Text>
            )}
            {error && (
                <Text role="alert" color="danger" variant="sm">
                    {error}
                </Text>
            )}
            {status?.failure && (
                <Text role="alert" color="warning" variant="sm">
                    {status.failure === 'expired'
                        ? m.desktop_settings_github_app_expired()
                        : status.failure === 'denied'
                          ? m.desktop_settings_github_app_denied()
                          : m.desktop_settings_github_app_unreachable()}
                </Text>
            )}
            {status && (
                <>
                    {!settings && !status.authorization && (
                        <Text
                            variant="xs"
                            color={status.connected ? undefined : 'secondary'}
                            weight={status.connected ? 'medium' : undefined}
                        >
                            {status.connected
                                ? m.desktop_settings_github_app_connected()
                                : compact
                                  ? m.desktop_settings_github_app_repo_hint()
                                  : m.desktop_settings_github_app_disconnected()}
                        </Text>
                    )}
                    {status.authorization ? (
                        <Box gap="sm">
                            <Text variant="xs" color="secondary">
                                {m.desktop_settings_github_app_enter_code()}
                            </Text>
                            <Box direction="row" gap="sm" align="center">
                                <Text variant="code" select="text">
                                    {status.authorization.userCode}
                                </Text>
                                <CopyButton
                                    value={status.authorization.userCode}
                                    size="xs"
                                    variant="filling"
                                    aria-label={m.desktop_settings_github_app_copy_code()}
                                />
                            </Box>
                            <Box direction="row" gap="sm" wrap>
                                <Button
                                    size={settings ? 'sm' : 'xs'}
                                    color="contrast"
                                    href={status.authorization.verificationUri}
                                    onPress={() => {
                                        if (status.authorization)
                                            copyWithFeedback(status.authorization.userCode, () => {});
                                    }}
                                >
                                    {compact
                                        ? m.desktop_settings_github_app_open()
                                        : m.desktop_settings_github_app_open_auth()}
                                </Button>
                                <Button
                                    size={settings ? 'sm' : 'xs'}
                                    variant="ghost"
                                    isPending={pending}
                                    onPress={() => void send(() => transport.cancelGitHubAppAuthorization())}
                                >
                                    {compact ? m.common_cancel() : m.desktop_settings_github_app_cancel_auth()}
                                </Button>
                            </Box>
                        </Box>
                    ) : (
                        !settings && actions
                    )}
                </>
            )}
            {error && (
                <Button size="sm" variant="bordered" isDisabled={pending} onPress={() => void refresh()}>
                    {m.desktop_try_again()}
                </Button>
            )}
        </Box>
    );
    const avatarSrc =
        settings && typeof transport.getGitAvatar === 'function'
            ? gitAvatarsOf(transport).src(CLOWDY_APP_AVATAR_EMAIL)
            : undefined;
    if (!settings) return details;
    return (
        <>
            <SettingsLayout.Row
                icon={
                    <span className={providerStyles.icon}>
                        <Avatar
                            size="sm"
                            rounded
                            src={avatarSrc}
                            fallback={<ClowdyAppMark />}
                            className={styles.avatar}
                        />
                    </span>
                }
                title={
                    <Box as="span" direction="row" align="center" gap="sm" wrap>
                        Clowdy GitHub App
                        <Chip
                            tone={!checking && !error && status?.connected ? 'success' : 'neutral'}
                            size="xs"
                            role="status"
                        >
                            {checking
                                ? m.desktop_settings_github_app_checking_short()
                                : error
                                  ? m.desktop_settings_github_app_check_failed()
                                  : status?.connected
                                    ? m.desktop_settings_github_app_connected_short()
                                    : status?.authorizing || status?.authorization
                                      ? m.desktop_settings_github_app_authorizing()
                                      : m.desktop_settings_github_app_disconnected()}
                        </Chip>
                    </Box>
                }
                description={m.desktop_settings_github_app_desc()}
            >
                {actions}
            </SettingsLayout.Row>
            {(error || status?.failure || status?.authorization) && (
                <SettingsLayout.Block>{details}</SettingsLayout.Block>
            )}
        </>
    );
});
