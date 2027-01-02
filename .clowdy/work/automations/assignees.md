# Assignees of a task

Task `CLO-1349`. A task holds people and AI roles in one list. Assigning a role starts nothing: starting work from a task is `CLO-285`.

## Data

- `task_assignees` has a row for each assignee: the task, the position, the kind (`user` or `role`), the ID and the last known name. Schema v55 in SQLite and Postgres puts the one person a task had at position 0 and drops `tasks.assigneeUserId`.
- At most 50 on a task, each once.
- A role has one switch, **Can be assigned to tasks** (`assignable`), in the editor of the roles of an Organization. It is off by default, and Default never has it. The roles of a device have no switch, since tasks live in Cloud.
- A person is shown by the name of their account. A role is shown by the name kept with the task, which follows when the role is renamed.

## Who can be added

People who reach the Space, and the roles of its Organization with the switch on. Who left, and a role that was removed or switched off, stays on the tasks by the last known name. They can be taken off and not be added again.

## Writing

A write says it in one way:

| Field | What it does |
| --- | --- |
| `assignees` | Puts the whole list, in order |
| `addAssignees`, `removeAssignees` | Changes the list and keeps what others changed in it. The app and the agents use these |
| `assigneeUserId` | For apps and agents older than the list: puts this person in the place of the first person, or at the end when there is none. `null` takes only the first person off |

So an older client that does not mention assignees changes nobody, and one that sets its single person never removes the others or a role. It reads the first person as `assigneeUserId`. An app in front of an older server reads its one person and says that the server has to be updated to change assignees.

A change of the app that touches only assignees asks for no revision, so two people who edit the list at once both keep their change. Together with other fields the revision still counts.

## Elsewhere

- The history has one line for a change, with the names before and after. Another order is no line.
- The filter matches any of the chosen people and roles, and lists who is on a task and gone.
- An import keeps IDs the Space has. Others come in by name, under new IDs, and behave as gone.
- Nobody was notified about an assignment before, so nothing changed there. A role gets no notification.
- Agents: `task_list --assignees`, `task_create --assignees`, `task_update --assignees`, `--add-assignees`, `--remove-assignees`, `--unassign`, and `task_assignees` for who there is.

Not here: teams as assignees, a main assignee, workload.
