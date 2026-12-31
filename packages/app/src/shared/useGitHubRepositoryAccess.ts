import { useEffect, useRef, useState } from 'react';

import { TransportError } from '../daemon/transport';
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
    /** How the repository is reached is the choice of the device's owner, and whoever reads this is not the owner. */
    const [restricted, setRestricted] = useState(false);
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
        setRestricted(false);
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
                if (!current.active || request !== current.sequence) return;
                if (failure instanceof TransportError && failure.status === 403) {
                    setRestricted(true);
                    setError('');
                } else setError(errorText(failure));
            } finally {
                if (current.active && request === current.sequence) setLoading(false);
            }
        };
        current.refresh = () => void refresh();
        const focus = () => void refresh();
        void refresh();
        window.addEventListener('focus', focus);
        const unsubscribe = watchGitHubChanges(
            transport,
            () => {},
            () => {
                changed.current?.();
                void refresh();
            }
        );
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

    return { access, error, restricted, loading, switching, switchMode, recheck };
}

export type GitHubAccessController = ReturnType<typeof useGitHubRepositoryAccess>;

const errorText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));
