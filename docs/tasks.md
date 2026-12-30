# Work on a task with an agent

Open **Tasks** in a Space connected to the collaboration backend. Create or
select a task on the board, then open a chat to work on it. To bring an existing
task into the current chat, ask the agent to use its key. The agent can inspect,
link, and claim the task with the session's `clowdy task` command:

```sh
clowdy task get CLO-42
clowdy task link CLO-42
clowdy task claim CLO-42
```

Use the task detail to follow edits and comments. The **Outputs** section holds
files and folders in the Space and links such as pull requests or external docs.
Ask the agent to add a deliverable when it's ready. An uploaded attachment is a
separate file stored with the task.

When a task spans several chats or checkouts, each working chat can declare its
work location. The location records the machine and checkout and can include a
pull request. Use `clowdy task location-add --help` from an agent session for the
available arguments.

After work is verified, mark the task Done. Archiving a closed task removes it
from the current board and keeps it available in the archive with the tasks
archived together with it.

For all available actions, run `clowdy task --help` from an agent session. For
implementation details, see the [task domain map](../.briefback/docs/map/tasks.md).
