import * as m from '@clowdy/i18n/messages';

import type { TaskAttachment, TaskId } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';

/** Keeps a file with a task: on the Space's backend, or in the store the fixtures have. */
export async function uploadTaskFile(
    root: RootStore,
    project: ProjectState,
    taskId: TaskId,
    file: File
): Promise<TaskAttachment> {
    if (project.source) return await project.source.uploadAttachment(taskId, file);

    const transport = root.transportFor({ projectId: project.id });

    if (!transport.uploadTaskAttachment) throw new Error(m.desktop_connections_tasks_unavailable());

    return await transport.uploadTaskAttachment(taskId, file);
}
