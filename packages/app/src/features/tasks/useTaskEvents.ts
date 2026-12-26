import { reaction } from 'mobx';
import { useEffect, useRef, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { FETCH_DELAY_MS } from './useTaskArtifacts';
import { REFRESH_DELAY_MS } from './useTaskComments';

import type { TaskEvent, TaskId } from '@clowdy/protocol';

const EMPTY: TaskEvent[] = [];

export interface TaskEventsState {
    events: TaskEvent[];
    /** Why the last read of durable events failed; previously loaded events remain visible. */
    error?: string;
    /** Re-reads the task's durable events after a failure. */
    retry: () => void;
}

const NOOP = () => undefined;

/**
 * Durable timeline events for a task, oldest first.
 * For backend Spaces, reads events cached on `project.source` (populated alongside comments in one `GET /tasks/:id` read).
 * For local projects, reads `TaskDetail.events` from the daemon and observes `ProjectState.eventsRevision(taskId)` via MobX `reaction`
 * so `task.event.added` / `task.upserted` trigger an immediate debounced refetch without waiting for an unrelated re-render.
 */
export function useTaskEvents(taskId: TaskId): TaskEventsState {
    const root = useRootStore();
    const project = useProjectState();
    const transport = useOptionalPlaceTransport({ projectId: project.id }) ?? root.transport;
    const directRevision = typeof project.eventsRevision === 'function' ? project.eventsRevision(taskId) : 0;
    const [observedRevision, setObservedRevision] = useState(0);
    const [attempt, setAttempt] = useState(0);
    const [result, setResult] = useState<{ taskId: TaskId; events: TaskEvent[]; error?: string }>();
    const shown = useRef<TaskId>(undefined);

    useEffect(() => {
        if (project.source || typeof project.eventsRevision !== 'function') return;

        return reaction(
            () => project.eventsRevision(taskId),
            () => setObservedRevision(value => value + 1)
        );
    }, [project, project.source, taskId]);

    const revision = directRevision + observedRevision;

    useEffect(() => {
        const readDetail = transport.getTaskDetail;
        if (project.source || typeof readDetail !== 'function') return;

        let isCurrent = true;
        const timer = setTimeout(
            () => {
                readDetail(taskId).then(
                    detail => {
                        if (!isCurrent) return;
                        shown.current = taskId;
                        setResult({ taskId, events: detail.events ?? [] });
                    },
                    error => {
                        if (!isCurrent) return;
                        const message = error instanceof Error ? error.message : String(error);
                        setResult(current => ({
                            taskId,
                            events: current?.taskId === taskId ? current.events : [],
                            error: message,
                        }));
                    }
                );
            },
            shown.current === taskId ? REFRESH_DELAY_MS : FETCH_DELAY_MS
        );

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [transport, project.source, taskId, revision, attempt]);

    if (project.source) {
        return { events: project.source.taskEvents(taskId), error: undefined, retry: NOOP };
    }

    return {
        events: result?.taskId === taskId ? result.events : EMPTY,
        error: result?.taskId === taskId ? result.error : undefined,
        retry: () => {
            setResult(current => (current?.taskId === taskId ? { ...current, error: undefined } : undefined));
            setAttempt(count => count + 1);
        },
    };
}
