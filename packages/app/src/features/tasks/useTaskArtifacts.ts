import { useEffect, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';

import type { Artifact, TaskId } from '@clowdy/protocol';

export type TaskArtifacts =
    | { status: 'loading' }
    | { status: 'ready'; artifacts: Artifact[] }
    | { status: 'failed'; message: string };

/**
 * How long the task has to stay open before its artifacts are fetched. Holding `J` opens a task every 30 ms or so, and each one
 * would ask the daemon for a panel that is gone before the answer comes back.
 */
export const FETCH_DELAY_MS = 120;

/**
 * The task's artifacts from the daemon, fetched again whenever an artifact is added, after a short pause so that a task the person is only passing by is not fetched.
 * A refetch keeps showing the old ones. With no task (one of a shared Space, whose artifacts this daemon does not have) nothing is fetched.
 */
export function useTaskArtifacts(taskId: TaskId | null): { state: TaskArtifacts; retry: () => void } {
    const root = useRootStore();
    const project = useProjectState();
    const transport = useOptionalPlaceTransport({ projectId: project.id }) ?? root.transport;
    const { artifactsRevision, isBackendSpace } = project;
    const [state, setState] = useState<TaskArtifacts>({ status: 'loading' });
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        if (taskId === null) return;

        let isCurrent = true;

        const timer = setTimeout(() => {
            // A backend keeps no artifacts with its tasks.
            const read = async () => (isBackendSpace ? undefined : await transport.getTaskDetail?.(taskId));
            read().then(
                detail => isCurrent && setState({ status: 'ready', artifacts: detail?.artifacts ?? [] }),
                error =>
                    isCurrent &&
                    setState({ status: 'failed', message: error instanceof Error ? error.message : String(error) })
            );
        }, FETCH_DELAY_MS);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [transport, taskId, artifactsRevision, isBackendSpace, attempt]);

    return {
        state,
        retry: () => {
            setState({ status: 'loading' });
            setAttempt(count => count + 1);
        },
    };
}
