import * as m from '@clowdy/i18n/messages';
import { LOCAL_TASK_ASSIGNEE_ID, localTaskAssignees } from '@clowdy/protocol';

import type { ProjectSettings } from '@clowdy/protocol';
import type { BackendTaskSource } from '../backends/taskSource';

export const UNASSIGNED_ID = '__unassigned';

export function assigneeMembers(source?: BackendTaskSource, settings?: ProjectSettings) {
    return source ? source.assignees : localTaskAssignees(settings);
}

export function currentAssigneeId(source?: BackendTaskSource) {
    return source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID;
}

export function assigneeOptions(source?: BackendTaskSource, settings?: ProjectSettings, includeArchived = false) {
    const me = currentAssigneeId(source);
    const members = assigneeMembers(source, settings).filter(member => includeArchived || !member.archived);
    return [
        {
            id: UNASSIGNED_ID,
            get label() {
                return m.desktop_workspace_unassigned_text();
            },
            kind: undefined,
        },
        ...members
            .filter(member => member.id === me)
            .map(member => ({
                id: member.id,
                get label() {
                    return m.desktop_workspace_me_text();
                },
                kind: member.kind,
            })),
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
    if (!id) return m.desktop_workspace_unassigned_text();
    if (id === currentAssigneeId(source)) return m.desktop_workspace_me_text();
    return (
        assigneeMembers(source, settings).find(member => member.id === id)?.name ??
        m.desktop_workspace_unknown_member_text()
    );
}
