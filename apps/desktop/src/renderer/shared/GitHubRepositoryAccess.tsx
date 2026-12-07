import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';
import { useEffect, useRef, useState } from 'react';

import { openEffects } from '../features/openWith';
import { GitHubAppConnection } from '../features/settings/github/GitHubAppConnection';

import type { GitHubRepositoryAccess as RepositoryAccess } from '@clowdy/protocol';
import type { PlaceRef, Transport } from '../daemon/transport';

/** Repository grants are checked independently, so granting another repository preserves earlier access. */
export function GitHubRepositoryAccess({
    transport,
    projectId,
    place,
    onGranted,
    outlined = false,
}: {
    transport: Transport;
    projectId: string;
    place: PlaceRef;
    onGranted?: () => void;
    outlined?: boolean;
}) {
    const [access, setAccess] = useState<RepositoryAccess>();
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [attempt, setAttempt] = useState(0);
    const granted = useRef(onGranted);
    granted.current = onGranted;
    const { folderId, workspaceId } = place;
    useEffect(() => {
        let active = true;
        let sequence = 0;
        const refresh = async () => {
            const request = ++sequence;
            setLoading(true);
            try {
                const result = await transport.getGitHubRepositoryAccess(projectId, { folderId, workspaceId });
                if (!active || request !== sequence) return;
                setAccess(result);
                setError('');
                if (result.state === 'granted') granted.current?.();
            } catch (failure) {
                if (active && request === sequence)
                    setError(failure instanceof Error ? failure.message : String(failure));
            } finally {
                if (active && request === sequence) setLoading(false);
            }
        };
        void refresh();
        const focus = () => void refresh();
        window.addEventListener('focus', focus);
        const unsubscribe = transport.subscribe(
            0,
            event => {
                if (event.data.type === 'github.changed') void refresh();
            },
            () => {}
        );
        return () => {
            active = false;
            window.removeEventListener('focus', focus);
            unsubscribe();
        };
    }, [transport, projectId, folderId, workspaceId, attempt]);
    const recheck = () => setAttempt(value => value + 1);

    if (!error && (access?.state === 'not_github' || access?.state === 'granted')) return null;
    const content = (
        <Box gap="sm" align="start" role="group" aria-label="GitHub repository access">
            {loading && !access && !error && (
                <Text variant="xs" role="status">
                    Checking GitHub access…
                </Text>
            )}
            {error && (
                <Text variant="xs" color="danger" role="alert">
                    {error}
                </Text>
            )}
            {access?.state === 'invalid_remote' && (
                <Text variant="xs" color="warning">
                    {access.detail}
                </Text>
            )}
            {access && 'owner' in access && access.state !== 'granted' && (
                <>
                    <Text variant="xs" weight="medium">
                        {access.owner}/{access.name}
                    </Text>
                    {access.state === 'login_required' ? (
                        <GitHubAppConnection transport={transport} onChanged={recheck} compact={outlined} />
                    ) : (
                        <>
                            <Text variant="xs" color="secondary">
                                {access.state === 'unavailable'
                                    ? 'GitHub access could not be checked'
                                    : 'Grant this repository to Clowdy, keeping your existing repository access'}
                            </Text>
                            {access.state === 'grant_required' && (
                                <Button
                                    size="sm"
                                    variant="bordered"
                                    isDisabled={loading}
                                    onPress={() => openEffects.openUrl(access.installUrl)}
                                >
                                    Grant GitHub access
                                </Button>
                            )}
                        </>
                    )}
                </>
            )}
            {(error || access?.state === 'unavailable') && (
                <Button size="sm" variant="bordered" isDisabled={loading} onPress={recheck}>
                    Try again
                </Button>
            )}
        </Box>
    );
    return outlined ? (
        <Card variant="bordered" size="sm" padding="md">
            {content}
        </Card>
    ) : (
        content
    );
}
