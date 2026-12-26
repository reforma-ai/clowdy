import * as m from '@clowdy/i18n/messages';
import { LOCAL_TASK_ASSIGNEE_ID, localTaskAssignees } from '@clowdy/protocol';

import type { BackendTaskSource } from '../backends/taskSource';

export const UNASSIGNED_ID = '__unassigned';

export function assigneeMembers(source?: BackendTaskSource) {
    return source ? source.assignees : localTaskAssignees();
}

export function currentAssigneeId(source?: BackendTaskSource) {
    return source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID;
}

export function assigneeOptions(source?: BackendTaskSource) {
    const me = currentAssigneeId(source);
    const members = assigneeMembers(source);
    return [
        {
            id: UNASSIGNED_ID,
            get label() {
                return m.desktop_workspace_unassigned_text();
            },
        },
        ...members
            .filter(member => member.id === me)
            .map(member => ({
                id: member.id,
                get label() {
                    return m.desktop_workspace_me_text();
                },
            })),
        ...members.filter(member => member.id !== me).map(member => ({ id: member.id, label: member.name })),
    ];
}

export function assigneeName(id: string | null | undefined, source?: BackendTaskSource): string {
    if (!id) return m.desktop_workspace_unassigned_text();
    if (id === currentAssigneeId(source)) return m.desktop_workspace_me_text();
    return assigneeMembers(source).find(member => member.id === id)?.name ?? m.desktop_workspace_unknown_member_text();
}
