import { LOCAL_TASK_ASSIGNEE_ID } from '@clowdy/protocol';

import type { BackendTaskSource } from '../backends/taskSource';

export const UNASSIGNED_ID = '__unassigned';

/** Only the members of the task's own Space are eligible. A legacy local Space has one human identity. */
export function assigneeOptions(source?: BackendTaskSource) {
    const me = source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID;
    const people = source ? source.assignees : [{ id: LOCAL_TASK_ASSIGNEE_ID, name: 'Me' }];
    return [
        { id: UNASSIGNED_ID, label: 'Unassigned' },
        ...people.filter(person => person.id === me).map(person => ({ id: person.id, label: 'Me' })),
        ...people.filter(person => person.id !== me).map(person => ({ id: person.id, label: person.name })),
    ];
}

export function assigneeName(id: string | null | undefined, source?: BackendTaskSource): string {
    if (!id) return 'Unassigned';
    if (id === (source ? source.connection?.user?.id : LOCAL_TASK_ASSIGNEE_ID)) return 'Me';
    return source?.assignees.find(person => person.id === id)?.name ?? 'Unknown member';
}
