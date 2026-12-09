import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { CopyButton, copyWithFeedback } from '@clowdy/components/CopyButton';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Github } from '@clowdy/icons/logo';
import { useCallback, useEffect, useRef, useState } from 'react';

import { watchGitHubChanges } from '../../../shared/watchGitHubChanges';

import type { GitHubAppStatus } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

/** Connection controls shared by Settings and contextual repository access requests */
export function GitHubAppConnection({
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
                    color="contrast"
                    isPending={connecting}
                    spinnerPlacement="start"
                    onPress={() => void send(() => transport.startGitHubAppAuthorization())}
                >
                    {!connecting && <Github size={14} aria-hidden="true" />}
                    Connect GitHub App
                </Button>
            )}
            {status.connected && (
                <>
                    <Button size={settings ? 'sm' : 'xs'} variant="bordered" href={status.installUrl}>
                        Manage repository access
                    </Button>
                    <Button
                        size={settings ? 'sm' : 'xs'}
                        variant={settings ? 'bordered' : 'ghost'}
                        isPending={pending}
                        onPress={() =>
                            void send(async () => {
                                await transport.disconnectGitHubApp();
                            })
                        }
                    >
                        Disconnect GitHub App
                    </Button>
                </>
            )}
        </Box>
    );

    const details = (
        <Box gap="sm">
            {!settings && !status && !error && (
                <Text role="status" variant="sm">
                    Checking GitHub App connection…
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
                        ? 'The authorization code expired — connect again'
                        : status.failure === 'denied'
                          ? 'GitHub authorization was declined — connect again to retry'
                          : 'GitHub could not be reached — try connecting again'}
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
                                ? 'GitHub App connected'
                                : compact
                                  ? 'Connect the GitHub App to reach this repository'
                                  : 'Not connected'}
                        </Text>
                    )}
                    {status.authorization ? (
                        <Box gap="sm">
                            <Text variant="xs" color="secondary">
                                Enter this code on GitHub to authorize Clowdy
                            </Text>
                            <Box direction="row" gap="sm" align="center">
                                <Text variant="code" select="text">
                                    {status.authorization.userCode}
                                </Text>
                                <CopyButton
                                    value={status.authorization.userCode}
                                    size="xs"
                                    variant="filling"
                                    aria-label="Copy code"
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
                                    {compact ? 'Open GitHub' : 'Open GitHub authorization'}
                                </Button>
                                <Button
                                    size={settings ? 'sm' : 'xs'}
                                    variant="ghost"
                                    isPending={pending}
                                    onPress={() => void send(() => transport.cancelGitHubAppAuthorization())}
                                >
                                    {compact ? 'Cancel' : 'Cancel authorization'}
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
                    Try again
                </Button>
            )}
        </Box>
    );
    if (!settings) return details;
    return (
        <>
            <SettingsLayout.Row
                title={
                    <Box as="span" direction="row" align="center" gap="sm" wrap>
                        Clowdy GitHub App
                        <Chip
                            tone={!checking && !error && status?.connected ? 'success' : 'neutral'}
                            size="xs"
                            role="status"
                        >
                            {checking
                                ? 'Checking connection'
                                : error
                                  ? 'Check failed'
                                  : status?.connected
                                    ? 'Connected'
                                    : status?.authorizing || status?.authorization
                                      ? 'Authorizing'
                                      : 'Not connected'}
                        </Chip>
                    </Box>
                }
                description="An alternative to GitHub CLI with access limited to selected repositories"
            >
                {actions}
            </SettingsLayout.Row>
            {(error || status?.failure || status?.authorization) && (
                <SettingsLayout.Block>{details}</SettingsLayout.Block>
            )}
        </>
    );
}
