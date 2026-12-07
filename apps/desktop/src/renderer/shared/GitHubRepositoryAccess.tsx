import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { FormField } from '@clowdy/components/FormField';
import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { Github } from '@clowdy/icons/logo';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { openEffects } from '../features/openWith';
import { GitHubAppConnection } from '../features/settings/github/GitHubAppConnection';
import { watchGitHubChanges } from './watchGitHubChanges';

import type { GitHubRepositoryAccess as RepositoryAccess } from '@clowdy/protocol';
import type { GitHubRepositoryAccessMode, PlaceRef, Transport } from '../daemon/transport';

type RepositoryState = Extract<RepositoryAccess, { owner: string }>;

/** The reads and switches of one place: a place that changed, or a newer request, makes an older answer stale. */
interface Requests {
    active: boolean;
    sequence: number;
    /** A switch is waiting for its answer; a read asked for meanwhile runs after it, so it cannot report the mode from before. */
    writing: boolean;
    deferred: boolean;
    refresh: () => void;
}

/**
 * How Git and GitHub reach a place's repository on GitHub. Git with the computer's own credentials and the person's GitHub CLI login is the default (`native`): `children` is what a contextual
 * (`outlined`) card shows then, and Settings names the mode and offers the optional Clowdy GitHub App. A repository the person switched to the app (`app`) uses only the app and its grant, and
 * fails closed without it: the card shows the grant and the way back. Grants are checked per repository, so granting another one keeps earlier access.
 */
export function GitHubRepositoryAccess({
    transport,
    projectId,
    place,
    onAccessChanged,
    outlined = false,
    children,
}: {
    transport: Transport;
    projectId: string;
    place: PlaceRef;
    /** Called when the repository is granted, and after a switch of mode: what Git and GitHub can do there changed. */
    onAccessChanged?: () => void;
    /** The contextual card of the Changes tab and the summary; without it, the row of a folder in Settings. */
    outlined?: boolean;
    /** What a contextual card shows while the repository uses Git and GitHub CLI, or before its mode is known. */
    children?: ReactNode;
}) {
    const [access, setAccess] = useState<RepositoryAccess>();
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [switching, setSwitching] = useState<GitHubRepositoryAccessMode>();
    const [attempt, setAttempt] = useState(0);
    const changed = useRef(onAccessChanged);
    changed.current = onAccessChanged;
    const requests = useRef<Requests>({
        active: false,
        sequence: 0,
        writing: false,
        deferred: false,
        refresh: () => {},
    });
    const { folderId, workspaceId } = place;
    useEffect(() => {
        const current: Requests = { active: true, sequence: 0, writing: false, deferred: false, refresh: () => {} };
        requests.current = current;
        const refresh = async () => {
            if (current.writing) {
                current.deferred = true;
                return;
            }
            const request = ++current.sequence;
            setLoading(true);
            try {
                const result = await transport.getGitHubRepositoryAccess(projectId, { folderId, workspaceId });
                if (!current.active || request !== current.sequence) return;
                setAccess(result);
                setError('');
                if (result.state === 'granted') changed.current?.();
            } catch (failure) {
                if (current.active && request === current.sequence) setError(errorText(failure));
            } finally {
                if (current.active && request === current.sequence) setLoading(false);
            }
        };
        current.refresh = () => void refresh();
        const focus = () => void refresh();
        window.addEventListener('focus', focus);
        const unsubscribe = watchGitHubChanges(transport, focus, () => {
            changed.current?.();
            void refresh();
        });
        return () => {
            current.active = false;
            window.removeEventListener('focus', focus);
            unsubscribe();
        };
    }, [transport, projectId, folderId, workspaceId, attempt]);
    const recheck = () => setAttempt(value => value + 1);

    const switchMode = async (repository: RepositoryState, mode: GitHubRepositoryAccessMode) => {
        const current = requests.current;
        if (!current.active || current.writing) return;
        // Answers of reads already on their way describe the mode from before.
        const request = ++current.sequence;
        current.writing = true;
        setSwitching(mode);
        setError('');
        try {
            const result = await transport.setGitHubRepositoryAccessMode(projectId, { folderId, workspaceId }, mode, {
                owner: repository.owner,
                name: repository.name,
            });
            if (!current.active || request !== current.sequence) return;
            setAccess(result);
            setLoading(false);
            changed.current?.();
        } catch (failure) {
            if (current.active && request === current.sequence) setError(errorText(failure));
        } finally {
            current.writing = false;
            if (current.active) {
                setSwitching(undefined);
                if (current.deferred) {
                    current.deferred = false;
                    current.refresh();
                }
            }
        }
    };

    const repository = access && 'owner' in access ? access : undefined;
    const app = repository?.mode === 'app';
    const busy = loading || switching !== undefined;
    const fallback = outlined && children ? <>{children}</> : null;
    if (!error && (!access || access.state === 'not_github')) return fallback;
    if (!error && repository && !app && outlined) return fallback;
    if (!error && repository && app && repository.state === 'granted' && outlined) return null;

    const switchButton = (mode: GitHubRepositoryAccessMode, label: string) =>
        repository && (
            <Button
                size="xs"
                variant="bordered"
                isDisabled={switching !== undefined && switching !== mode}
                isPending={switching === mode}
                onPress={() => void switchMode(repository, mode)}
            >
                {label}
            </Button>
        );

    const modeField = !outlined && repository && (
        <FormField layout="vertical">
            <FormField.Label>GitHub access</FormField.Label>
            <FormField.Description>Choose how Clowdy accesses this repository</FormField.Description>
            <ToggleButtonGroup
                aria-label="GitHub access"
                fullWidth
                selectedKeys={[switching ?? repository.mode]}
                isDisabled={switching !== undefined}
                onSelectionChange={keys => {
                    const mode = [...keys][0];
                    if (mode === 'native' || mode === 'app') void switchMode(repository, mode);
                }}
            >
                <ToggleButtonGroupItem value="native">Git and GitHub CLI</ToggleButtonGroupItem>
                <ToggleButtonGroupItem value="app">Clowdy GitHub App</ToggleButtonGroupItem>
            </ToggleButtonGroup>
        </FormField>
    );

    const content = (
        <Box gap="sm" align={outlined ? 'start' : 'stretch'} role="group" aria-label="GitHub repository access">
            {modeField}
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
            {outlined && repository && (
                <Text variant="xs" weight="medium">
                    {repository.owner}/{repository.name}
                    <Text variant="xs" color="secondary">
                        {app ? ' uses the Clowdy GitHub App' : ' uses Git and GitHub CLI'}
                    </Text>
                </Text>
            )}
            {outlined && repository && !app && (
                <>
                    <Text variant="xs" color="secondary">
                        Git uses the credentials set up on this computer, and pull requests, checks and publishing use
                        your GitHub CLI login. You can switch this repository to the optional Clowdy GitHub App.
                    </Text>
                    {switchButton('app', 'Use GitHub App')}
                </>
            )}
            {repository && app && (
                <>
                    {outlined && (
                        <Text variant="xs" color="secondary">
                            {repository.state === 'granted'
                                ? 'Clowdy reaches this repository only through the app, never through Git credentials or GitHub CLI'
                                : 'Clowdy reaches this repository only through the app. Until it has access, fetch, push and pull requests stop instead of using Git credentials or GitHub CLI.'}
                        </Text>
                    )}
                    {repository.state === 'login_required' && (
                        <GitHubAppConnection transport={transport} onChanged={recheck} compact={outlined} />
                    )}
                    {repository.state === 'grant_required' && (
                        <Button
                            size="xs"
                            color="contrast"
                            isDisabled={busy}
                            onPress={() => openEffects.openUrl(repository.installUrl)}
                        >
                            <Github size={14} aria-hidden="true" />
                            Grant GitHub access
                        </Button>
                    )}
                    {repository.state === 'unavailable' && (
                        <Text variant="xs" color="secondary">
                            GitHub access could not be checked
                        </Text>
                    )}
                    {outlined && switchButton('native', 'Use Git and GitHub CLI')}
                </>
            )}
            {(error || (app && repository?.state === 'unavailable')) && (
                <Button size="sm" variant="bordered" isDisabled={busy} onPress={recheck}>
                    Try again
                </Button>
            )}
        </Box>
    );
    return outlined ? (
        <>
            {!app && children}
            <Card variant="bordered" size="sm" padding="md">
                {content}
            </Card>
        </>
    ) : (
        content
    );
}

const errorText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
