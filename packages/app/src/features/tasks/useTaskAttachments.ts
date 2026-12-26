import { reaction } from 'mobx';
import { useEffect, useState } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { FETCH_DELAY_MS } from './useTaskArtifacts';

import type { TaskAttachment, TaskId } from '@clowdy/protocol';

export function useTaskAttachments(taskId: TaskId) {
    const root = useRootStore();
    const project = useProjectState();
    const transport = useOptionalPlaceTransport({ projectId: project.id }) ?? root.transport;
    const [revision, setRevision] = useState(0);
    useEffect(
        () =>
            reaction(
                () => project.commentsRevision(taskId),
                () => setRevision(value => value + 1)
            ),
        [project, taskId]
    );
    const [result, setResult] = useState<{ taskId: TaskId; attachments: TaskAttachment[]; error?: string }>();
    const [attempt, setAttempt] = useState(0);
    const source = project.source;
    useEffect(() => {
        let current = true;
        const timer = setTimeout(() => {
            const load = async () =>
                source
                    ? await source.attachments(taskId)
                    : ((await transport.getTaskDetail?.(taskId))?.attachments ?? []);
            load().then(
                attachments => current && setResult({ taskId, attachments }),
                error =>
                    current &&
                    setResult(previous => ({
                        taskId,
                        attachments: previous?.taskId === taskId ? previous.attachments : [],
                        error: error instanceof Error ? error.message : String(error),
                    }))
            );
        }, FETCH_DELAY_MS);
        return () => {
            current = false;
            clearTimeout(timer);
        };
    }, [source, transport, taskId, revision, attempt]);
    return {
        attachments: result?.taskId === taskId ? result.attachments : [],
        error: result?.taskId === taskId ? result.error : undefined,
        loading: result?.taskId !== taskId,
        refresh: () => setAttempt(value => value + 1),
    };
}
