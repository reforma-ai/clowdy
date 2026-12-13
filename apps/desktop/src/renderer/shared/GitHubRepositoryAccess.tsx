import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { FormField } from '@clowdy/components/FormField';
import { Text } from '@clowdy/components/Text';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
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

/** Reads and writes the daemon's per-repository preference with stale-response protection. */
export function useGitHubRepositoryAccess({
    transport,
    projectId,
    place,
    onAccessChanged,
    enabled = true,
}: {
    transport: Transport;
    projectId: string;
    place: PlaceRef;
    onAccessChanged?: () => void;
    enabled?: boolean;
}) {
    const [access, setAccess] = useState<RepositoryAccess>();
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [switching, setSwitching] = useState<GitHubRepositoryAccessMode>();
    const [attempt, setAttempt] = useState(0);
    const lastAccess = useRef<RepositoryAccess>(undefined);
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
        lastAccess.current = undefined;
        setAccess(undefined);
        setError('');
        setLoading(true);
        setSwitching(undefined);
    }, [transport, projectId, folderId, workspaceId, enabled]);

    useEffect(() => {
        if (!enabled) return;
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
                const previous = lastAccess.current;
                lastAccess.current = result;
                // Initial access and unchanged focus reads do not invalidate facts already being read.
                if (
                    result.state === 'granted' &&
                    previous &&
                    (previous.state !== 'granted' ||
                        previous.owner !== result.owner ||
                        previous.name !== result.name ||
                        previous.mode !== result.mode)
                )
                    changed.current?.();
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
    }, [transport, projectId, folderId, workspaceId, attempt, enabled]);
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
            lastAccess.current = result;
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

    return { access, error, loading, switching, switchMode, recheck };
}

export type GitHubAccessController = ReturnType<typeof useGitHubRepositoryAccess>;

/** Contextual GitHub grant recovery; the full access picker is also available in the chat summary. */
export function GitHubRepositoryAccess({
    transport,
    projectId,
    place,
    onAccessChanged,
    outlined = false,
    children,
    controller,
}: {
    transport: Transport;
    projectId: string;
    place: PlaceRef;
    onAccessChanged?: () => void;
    outlined?: boolean;
    children?: ReactNode;
    controller?: GitHubAccessController;
}) {
    const local = useGitHubRepositoryAccess({
        transport,
        projectId,
        place,
        onAccessChanged,
        enabled: !controller,
    });
    const { access, error, loading, switching, switchMode, recheck } = controller ?? local;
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
            <FormField.Label>{m.desktop_settings_extra_github_access()}</FormField.Label>
            <FormField.Description>
                {m.desktop_settings_extra_choose_how_clowdy_accesses_this_repository()}
            </FormField.Description>
            <ToggleButtonGroup
                aria-label={m.desktop_settings_extra_github_access()}
                fullWidth
                selectedKeys={[switching ?? repository.mode]}
                isDisabled={switching !== undefined}
                onSelectionChange={keys => {
                    const mode = [...keys][0];
                    if (mode === 'native' || mode === 'app') void switchMode(repository, mode);
                }}
            >
                <ToggleButtonGroupItem value="native">
                    {m.desktop_settings_extra_git_and_github_cli()}
                </ToggleButtonGroupItem>
                <ToggleButtonGroupItem value="app">Clowdy GitHub App</ToggleButtonGroupItem>
            </ToggleButtonGroup>
        </FormField>
    );

    const content = (
        <Box
            gap="sm"
            align={outlined ? 'start' : 'stretch'}
            role="group"
            aria-label={m.desktop_settings_extra_github_repository_access()}
        >
            {modeField}
            {error && (
                <Box gap="xs">
                    {outlined && (
                        <Text variant="xs" weight="medium">
                            GitHub access problem
                        </Text>
                    )}
                    <Text variant="xs" color="danger" select="text" role="alert">
                        {error}
                    </Text>
                </Box>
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
            <Card variant="bordered" size="sm" padding="md" fullWidth>
                {content}
            </Card>
        </>
    ) : (
        content
    );
}

const errorText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
