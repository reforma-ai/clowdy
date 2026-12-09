import { LOCAL_TASK_ASSIGNEE_ID, localTaskAssignees } from '@clowdy/protocol';

import type { ProjectSettings } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export const UNASSIGNED_ID = '__unassigned';

export function assigneeMembers(source?: BackendTaskSource, settings?: ProjectSettings) {
    return source ? source.assignees : localTaskAssignees(settings);
}

export function assigneeOptions(source?: BackendTaskSource, settings?: ProjectSettings, includeArchived = false) {
    const me = source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID;
    const members = assigneeMembers(source, settings).filter(member => includeArchived || !member.archived);
    return [
        { id: UNASSIGNED_ID, label: 'Unassigned', kind: undefined },
        ...members
            .filter(member => member.id === me)
            .map(member => ({ id: member.id, label: 'Me', kind: member.kind })),
        ...members
            .filter(member => member.id !== me)
            .map(member => ({ id: member.id, label: member.name, kind: member.kind })),
    ];
}

export function assigneeName(
    id: string | null | undefined,
    source?: BackendTaskSource,
    settings?: ProjectSettings
): string {
    if (!id) return 'Unassigned';
    if (id === (source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID)) return 'Me';
    return assigneeMembers(source, settings).find(member => member.id === id)?.name ?? 'Unknown member';
}
