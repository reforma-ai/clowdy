import { newId } from '../ids';

import type { Database } from 'bun:sqlite';

export interface Migration {
    /** Becomes `PRAGMA user_version` once applied. Versions are consecutive from 1. */
    version: number;
    /**
     * Runs with foreign keys off, for a migration that rebuilds a table (create a new one, copy, drop the old, rename): with them on, dropping
     * the old table would delete every row that references it. The keys are checked before the migration commits.
     */
    rebuildsTables?: boolean;
    up(db: Database): void;
}

export const MIGRATIONS: Migration[] = [
    {
        version: 1,
        up(db) {
            db.run(`
                CREATE TABLE projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    path TEXT NOT NULL UNIQUE,
                    task_prefix TEXT NOT NULL,
                    settings TEXT NOT NULL DEFAULT '{}',
                    next_task_number INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL
                );

                CREATE TABLE task_statuses (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    category TEXT NOT NULL,
                    position INTEGER NOT NULL
                );
                CREATE INDEX task_statuses_project ON task_statuses(project_id, position);

                CREATE TABLE chats (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    orchestrator_run_id TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX chats_project ON chats(project_id, updated_at);

                CREATE TABLE tasks (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    number INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    status_id TEXT NOT NULL REFERENCES task_statuses(id),
                    created_by TEXT NOT NULL,
                    external TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    UNIQUE (project_id, number)
                );

                CREATE TABLE task_deps (
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    depends_on_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    PRIMARY KEY (task_id, depends_on_id)
                );
                CREATE INDEX task_deps_reverse ON task_deps(depends_on_id);

                CREATE TABLE chat_task_links (
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    PRIMARY KEY (chat_id, task_id)
                );
                CREATE INDEX chat_task_links_task ON chat_task_links(task_id);

                CREATE TABLE runs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    parent_run_id TEXT REFERENCES runs(id),
                    root_run_id TEXT NOT NULL,
                    chat_id TEXT REFERENCES chats(id),
                    role TEXT NOT NULL,
                    name TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL,
                    status_reason TEXT,
                    engine TEXT NOT NULL,
                    model TEXT,
                    session_id TEXT,
                    worktree TEXT,
                    result TEXT,
                    error TEXT,
                    usage TEXT,
                    created_at INTEGER NOT NULL,
                    started_at INTEGER,
                    finished_at INTEGER
                );
                CREATE INDEX runs_project ON runs(project_id, created_at);
                CREATE INDEX runs_status ON runs(status);
                CREATE INDEX runs_parent ON runs(parent_run_id);

                CREATE TABLE run_task_links (
                    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    relation TEXT NOT NULL,
                    PRIMARY KEY (run_id, task_id, relation)
                );
                CREATE INDEX run_task_links_task ON run_task_links(task_id);

                CREATE TABLE stream_items (
                    id TEXT PRIMARY KEY,
                    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    seq INTEGER NOT NULL,
                    at INTEGER NOT NULL,
                    body TEXT NOT NULL,
                    UNIQUE (run_id, seq)
                );

                CREATE TABLE artifacts (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
                    task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
                    kind TEXT NOT NULL,
                    title TEXT NOT NULL,
                    ref TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX artifacts_task ON artifacts(task_id);

                CREATE TABLE events (
                    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
                    at INTEGER NOT NULL,
                    project_id TEXT NOT NULL,
                    type TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE INDEX events_project ON events(project_id, cursor);

                CREATE TABLE commands (
                    request_id TEXT PRIMARY KEY,
                    result TEXT NOT NULL,
                    at INTEGER NOT NULL
                );
            `);
        },
    },
    {
        version: 2,
        up(db) {
            db.run(`
                ALTER TABLE runs ADD COLUMN origin TEXT;
                ALTER TABLE runs ADD COLUMN idempotency_key TEXT;
                ALTER TABLE runs ADD COLUMN cwd TEXT;
                ALTER TABLE runs ADD COLUMN next_prompt TEXT;
                ALTER TABLE runs ADD COLUMN outcome TEXT;
                ALTER TABLE runs ADD COLUMN pid INTEGER;
                ALTER TABLE runs ADD COLUMN pgid INTEGER;
                ALTER TABLE runs ADD COLUMN process_started_at INTEGER;
                CREATE UNIQUE INDEX runs_idempotency ON runs(parent_run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

                CREATE TABLE run_mailbox (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    child_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                    created_at INTEGER NOT NULL,
                    delivered_at INTEGER,
                    UNIQUE (run_id, child_run_id)
                );
                CREATE INDEX run_mailbox_pending ON run_mailbox(run_id) WHERE delivered_at IS NULL;

                CREATE TABLE engine_pauses (
                    engine TEXT PRIMARY KEY,
                    until INTEGER NOT NULL
                );
            `);
        },
    },
    {
        version: 3,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN archived_at INTEGER');
        },
    },
    {
        version: 4,
        up(db) {
            // Files the person attached to a message. The bytes live in <dataDir>/attachments/<id>/<name>. A file is unsent
            // (chat_id and run_id NULL) from its upload until a chat.send claims it; the rows of a deleted chat go with it.
            db.run(`
                CREATE TABLE attachments (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    media_type TEXT NOT NULL,
                    size INTEGER NOT NULL,
                    chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
                    run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX attachments_project ON attachments(project_id);
                CREATE INDEX attachments_chat ON attachments(chat_id) WHERE chat_id IS NOT NULL;
                CREATE INDEX attachments_unsent ON attachments(created_at) WHERE chat_id IS NULL;
            `);
        },
    },
    {
        version: 5,
        up(db) {
            // A chat is bound to an agent, a model and a reasoning level (see `Chat`); the run carries the level its next turn applies.
            // A chat that already has an orchestrator takes the agent and model that orchestrator runs on.
            db.run(`
                ALTER TABLE chats ADD COLUMN engine TEXT;
                ALTER TABLE chats ADD COLUMN model TEXT;
                ALTER TABLE chats ADD COLUMN effort TEXT;
                ALTER TABLE runs ADD COLUMN effort TEXT;
                UPDATE chats SET
                    engine = (SELECT engine FROM runs WHERE runs.id = chats.orchestrator_run_id),
                    model = (SELECT model FROM runs WHERE runs.id = chats.orchestrator_run_id)
                WHERE orchestrator_run_id IS NOT NULL;
            `);
        },
    },
    {
        version: 6,
        up(db) {
            // The context window of a run's session, as `{ used, size }` in tokens (see `Run.context`).
            db.run('ALTER TABLE runs ADD COLUMN context TEXT');
        },
    },
    {
        version: 7,
        up(db) {
            // The personal space is a project flagged `personal` (at most one); `position` is the person's order of the others.
            // Projects that exist keep the order they were made in.
            db.run(`
                ALTER TABLE projects ADD COLUMN personal INTEGER NOT NULL DEFAULT 0;
                ALTER TABLE projects ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
                UPDATE projects SET position = ordered.position
                FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at, id) AS position FROM projects) AS ordered
                WHERE projects.id = ordered.id;
                CREATE UNIQUE INDEX projects_personal ON projects(personal) WHERE personal = 1;
            `);
        },
    },
    {
        version: 8,
        up(db) {
            // A native sub-agent keeps the id of its parent's tool call that started it (see `Run.parentToolCallId`).
            db.run('ALTER TABLE runs ADD COLUMN parent_tool_call_id TEXT');
        },
    },
    {
        version: 9,
        up(db) {
            // Messages waiting for a chat's busy orchestrator, as a JSON array of `QueuedMessage`, and why the queue holds (see `Chat.queue`).
            db.run(`
                ALTER TABLE chats ADD COLUMN queue TEXT;
                ALTER TABLE chats ADD COLUMN queue_paused TEXT;
            `);
        },
    },
    {
        version: 10,
        up(db) {
            // Why a failed run failed, as the engine classed it (see `Run.failureCode`).
            db.run('ALTER TABLE runs ADD COLUMN failure_code TEXT');
        },
    },
    {
        version: 11,
        rebuildsTables: true,
        up(db) {
            // A project is a list of folders (see `Project.folders`), and a folder may be in several projects: the folders get a table of their own,
            // each project's folder becomes its first, and `projects` is rebuilt without its unique `path`, which SQLite cannot drop in place.
            db.run(`
                CREATE TABLE project_folders (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    path TEXT NOT NULL,
                    position INTEGER NOT NULL,
                    UNIQUE (project_id, path)
                );
                CREATE INDEX project_folders_path ON project_folders(path);
            `);

            const insert = db.query('INSERT INTO project_folders (id, project_id, path, position) VALUES (?, ?, ?, 0)');

            for (const { id, path } of db.query('SELECT id, path FROM projects').all() as {
                id: string;
                path: string;
            }[]) {
                insert.run(newId('fld'), id, path);
            }

            db.run(`
                CREATE TABLE projects_rebuilt (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    task_prefix TEXT NOT NULL,
                    settings TEXT NOT NULL DEFAULT '{}',
                    next_task_number INTEGER NOT NULL DEFAULT 1,
                    created_at INTEGER NOT NULL,
                    personal INTEGER NOT NULL DEFAULT 0,
                    position INTEGER NOT NULL DEFAULT 0
                );
                INSERT INTO projects_rebuilt (id, name, task_prefix, settings, next_task_number, created_at, personal, position)
                    SELECT id, name, task_prefix, settings, next_task_number, created_at, personal, position FROM projects;
                DROP TABLE projects;
                ALTER TABLE projects_rebuilt RENAME TO projects;
                CREATE UNIQUE INDEX projects_personal ON projects(personal) WHERE personal = 1;
            `);
        },
    },
    {
        version: 12,
        up(db) {
            // What an agent has open in the background while its session outlives a turn, as a JSON array of `BackgroundItem` (see `Run.background`).
            db.run('ALTER TABLE runs ADD COLUMN background TEXT');
        },
    },
    {
        version: 13,
        up(db) {
            // What a run had open in the background when a restart cut its session off (JSON array of `BackgroundItem`), kept until its next turn tells the agent it is lost.
            db.run('ALTER TABLE runs ADD COLUMN lost_background TEXT');
        },
    },
    {
        version: 14,
        up(db) {
            // A native sub-agent whose session can end it alone (see `Run.canStopAlone`); NULL for every other run.
            db.run('ALTER TABLE runs ADD COLUMN can_stop_alone INTEGER');
        },
    },
    {
        version: 15,
        up(db) {
            // Runs no longer start child runs of their own (`run_spawn` is gone), and what such runs left behind stays as history in the smaller model. A
            // child that was still active is stopped, since nothing drives it any more; then every started child reads as a sub-agent (`native`), a verifier
            // as an executor, and a parent that waited for its children as finished, what it had open in the background kept for its next message. The links
            // of the verifiers go, and so do the mailbox of finished children, the idempotency key of a start and the outcome a child reported.
            const now = Date.now();

            // A task In progress whose work stops here goes back to To do, as a run that ends without finishing moves its task (`RunService.syncTasks`):
            // the update does not go through the status machine. A task that another run still works on, one that stays active, keeps its column.
            db.query(`
                UPDATE tasks SET updated_at = ?, status_id = (
                    SELECT s.id FROM task_statuses s WHERE s.project_id = tasks.project_id AND s.category = 'todo' ORDER BY s.position LIMIT 1
                )
                WHERE status_id IN (SELECT id FROM task_statuses WHERE category = 'active')
                AND EXISTS (SELECT 1 FROM task_statuses s WHERE s.project_id = tasks.project_id AND s.category = 'todo')
                AND id IN (
                    SELECT l.task_id FROM run_task_links l JOIN runs r ON r.id = l.run_id
                    WHERE l.relation = 'assigned' AND r.origin = 'spawned' AND r.status IN ('queued', 'running', 'waiting_children', 'waiting_background', 'waiting_user', 'blocked')
                )
                AND NOT EXISTS (
                    SELECT 1 FROM run_task_links l JOIN runs r ON r.id = l.run_id
                    WHERE l.task_id = tasks.id AND l.relation = 'assigned' AND r.origin IS NOT 'spawned' AND r.status IN ('queued', 'running', 'waiting_background', 'waiting_user', 'blocked')
                )
            `).run(now);
            db.query(`
                UPDATE runs SET status = 'cancelled', status_reason = 'Stopped by an update of Clowdy', finished_at = ?, background = NULL
                WHERE origin = 'spawned' AND status IN ('queued', 'running', 'waiting_children', 'waiting_background', 'waiting_user', 'blocked')
            `).run(now);
            db.query(`
                UPDATE runs SET status = 'succeeded', status_reason = NULL, finished_at = ?, lost_background = COALESCE(lost_background, background), background = NULL
                WHERE status = 'waiting_children'
            `).run(now);
            db.run(`
                UPDATE runs SET origin = 'native' WHERE origin = 'spawned';
                UPDATE runs SET role = 'executor' WHERE role = 'verifier';
                DELETE FROM run_task_links WHERE relation = 'verifies';
                DROP INDEX IF EXISTS run_mailbox_pending;
                DROP TABLE IF EXISTS run_mailbox;
                DROP INDEX IF EXISTS runs_idempotency;
                ALTER TABLE runs DROP COLUMN idempotency_key;
                ALTER TABLE runs DROP COLUMN outcome;
            `);
        },
    },
    {
        version: 16,
        up(db) {
            // A thread: a chat that an agent of another chat started (see `Chat.parentChatId`). NULL for a chat the person made, which every chat of an
            // older database is. The index finds a chat's threads.
            db.run(`
                ALTER TABLE chats ADD COLUMN parent_chat_id TEXT;
                CREATE INDEX chats_parent ON chats(parent_chat_id) WHERE parent_chat_id IS NOT NULL;
            `);
        },
    },
    {
        version: 17,
        up(db) {
            // The folder of the project a chat works in (see `Chat.folderId`); NULL for a chat that follows the main folder, which is every chat of an older
            // database. No foreign key: `upsertProject` writes the folder rows anew, which would clear the column of every chat. A project update clears the
            // chats of a folder that left.
            db.run('ALTER TABLE chats ADD COLUMN folder_id TEXT');
        },
    },
    {
        version: 18,
        up(db) {
            // A rewind point: the agent's own id of the message an `assistant` item holds, kept on the item that ends a turn so the agent's session can be cut
            // there (see `StreamItem.canFork`). NULL on every other item, and on every item an older database has. Never sent to clients.
            db.run('ALTER TABLE stream_items ADD COLUMN provider_ref TEXT');
        },
    },
    {
        version: 19,
        up(db) {
            // A fork: a chat made from an answer of another chat (see `Chat.forkedFrom`). NULL for every other chat, and for every chat of an older database.
            // `source_chat_id` is deliberately no foreign key and has no index: the fork lives on when its source is deleted, and nothing looks forks up by it.
            db.run(`
                ALTER TABLE chats ADD COLUMN source_chat_id TEXT;
                ALTER TABLE chats ADD COLUMN forked_at_seq INTEGER;
            `);
        },
    },
    {
        version: 20,
        up(db) {
            // A task inside a task (see `Task.parentId`): NULL for a root, which every task of an older database is. The foreign key clears the column of
            // a task whose parent row goes (the domain moves the children up first, so this only guards a bypass). `closed_at` is when the task entered a closed status
            // (`Task.closedAt`); a task that is closed already gets the time of its last change, the closest thing an older database knows.
            db.run(`
                ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
                CREATE INDEX tasks_parent ON tasks(parent_id) WHERE parent_id IS NOT NULL;
                ALTER TABLE tasks ADD COLUMN closed_at INTEGER;
                UPDATE tasks SET closed_at = updated_at
                    WHERE status_id IN (SELECT id FROM task_statuses WHERE category IN ('done', 'canceled'));
            `);
        },
    },
    {
        version: 21,
        up(db) {
            // The comments on a task (see `TaskComment`); a task that goes takes them along. `author` is an `Actor` as JSON, `edited_at` stays NULL until a
            // body is changed. The index serves the paged read, which goes by `created_at` (the id settles a tie).
            db.run(`
                CREATE TABLE task_comments (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    author TEXT NOT NULL,
                    body TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    edited_at INTEGER
                );
                CREATE INDEX task_comments_task ON task_comments(task_id, created_at);
            `);
        },
    },
    {
        version: 22,
        up(db) {
            // When a task went into the archive (see `Task.archivedAt`): NULL for a task that is not archived, which every task of an older database is. The
            // tasks archived together share the value. Partial, so the live tasks, which are nearly all of them, keep out of the index that serves the archive's
            // paging and count.
            db.run(`
                ALTER TABLE tasks ADD COLUMN archived_at INTEGER;
                CREATE INDEX tasks_archived ON tasks(project_id, archived_at) WHERE archived_at IS NOT NULL;
            `);
        },
    },
    {
        version: 23,
        up(db) {
            // Whether a question or a request for permission of the run is open to the person, whatever its status (see `Run.awaitingUser`): 1 while one is,
            // NULL otherwise, which is every run of an older database. What is open dies with the daemon, so the next start clears it (`RunService.recover`).
            db.run('ALTER TABLE runs ADD COLUMN awaiting_user INTEGER');
        },
    },
    {
        version: 24,
        up(db) {
            // What the worktrees made from a folder need (see `ProjectFolder.settings`): `FolderSettings` as JSON, NULL while the folder has none, which is every folder of
            // an older database. It sits on the project's row of the folder, not on the path: the same folder in two projects has two sets.
            db.run('ALTER TABLE project_folders ADD COLUMN settings TEXT');
        },
    },
    {
        version: 25,
        up(db) {
            // The worktrees chats work in (see `ChatWorkspace`): one row per worktree, which chats point at through `chats.workspace_id` (NULL for a chat that
            // works in its folder itself, which every chat of an older database is), so several chats, their threads and their forks can share one. `managed` is 1
            // for a worktree Clowdy made (under the workspaces folder), which it may remove; `ready` is 0 until the first turn has made it. No foreign keys: a project
            // update rewrites the folder rows, and a chat and a worktree outlive each other (a deleted chat leaves its worktree on disk).
            db.run(`
                CREATE TABLE workspaces (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    folder_id TEXT NOT NULL,
                    path TEXT NOT NULL,
                    branch TEXT,
                    base TEXT,
                    managed INTEGER NOT NULL,
                    ready INTEGER NOT NULL,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX workspaces_project ON workspaces(project_id);
                ALTER TABLE chats ADD COLUMN workspace_id TEXT;
                CREATE INDEX chats_workspace ON chats(workspace_id) WHERE workspace_id IS NOT NULL;
            `);
        },
    },
    {
        version: 26,
        up(db) {
            // The files the person marked as viewed in the Changes tab (see `GitViewedMark`): one row for a file in a scope of a place. A place is the folder's own checkout
            // (`workspace_id` empty, never NULL, so the key can hold it) or a worktree of it. `scope_key` is built by the daemon, never taken from a client: `uncommitted`,
            // `branch:<base>`, `all:<base>` or `commit:<hash>`. `revision` is the file's own (`GitChangedFile.revision`) when it was marked: the client calls a file viewed only
            // while its revision is still this one. No foreign keys, as the other tables of places have none: the rows of a worktree go with its row (`deleteWorkspace`) and a
            // project's with the project.
            db.run(`
                CREATE TABLE viewed_files (
                    project_id TEXT NOT NULL,
                    folder_id TEXT NOT NULL,
                    workspace_id TEXT NOT NULL,
                    scope_key TEXT NOT NULL,
                    path TEXT NOT NULL,
                    revision TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, folder_id, workspace_id, scope_key, path)
                );
                CREATE INDEX viewed_files_workspace ON viewed_files(workspace_id) WHERE workspace_id <> '';
            `);
        },
    },
    {
        version: 27,
        up(db) {
            // What the chat's latest orchestrator turn changed (see `ChatLastRun`): `{ startTree, endTree, seq, at }` as JSON, the two trees of the chat's place that the daemon
            // took when the turn started and ended. NULL for a chat whose latest turn changed nothing, could not be measured, or never ran, which is every chat of an older
            // database. Written only by the daemon at a turn's end (`setChatLastRun`) and by no update of a chat, so a stale copy of a chat cannot bring an old turn back. The
            // chat's row holds it, so deleting the chat takes it along, and no foreign key is needed.
            db.run('ALTER TABLE chats ADD COLUMN last_run TEXT');
        },
    },
    {
        version: 28,
        up(db) {
            // The current period of work (Run.activeSince). Older runs have no reliable start for this period.
            db.run('ALTER TABLE runs ADD COLUMN active_since INTEGER');
        },
    },
    {
        version: 29,
        up(db) {
            // A branch's last complete pull request history survives an offline read and is shared by all folders of the repository.
            // An archive marks a pull request in that repository and is independent of its branch, worktree or chat.
            db.run(`
                CREATE TABLE git_pull_request_history (
                    repository TEXT NOT NULL,
                    branch TEXT NOT NULL,
                    data TEXT NOT NULL,
                    PRIMARY KEY (repository, branch)
                );
                CREATE TABLE git_pull_request_archives (
                    repository TEXT NOT NULL,
                    number INTEGER NOT NULL,
                    PRIMARY KEY (repository, number)
                );
            `);
        },
    },
    {
        version: 30,
        up(db) {
            // When the person put a native sub-agent away (Run.archivedAt), as `chats.archived_at` does for a chat. NULL for every run that is shown. Only `setRunArchivedAt` writes
            // it: `upsertRun` never does after the insert, so a run saved from an older copy cannot bring a sub-agent back.
            db.run('ALTER TABLE runs ADD COLUMN archived_at INTEGER');
        },
    },
    {
        version: 31,
        up(db) {
            db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        },
    },
    {
        version: 32,
        up(db) {
            db.run('ALTER TABLE runs ADD COLUMN usage_limit_until INTEGER');
        },
    },
    {
        version: 33,
        up(db) {
            db.run('ALTER TABLE runs ADD COLUMN strict_model INTEGER');
        },
    },
    {
        version: 34,
        up(db) {
            // The files and folders a task points at (see `Task.references`): a JSON list of `{ folderId, path }`, NULL while the task has none, which is every task of an
            // older database. Not `references`: that is a keyword of SQL.
            db.run('ALTER TABLE tasks ADD COLUMN refs TEXT');
        },
    },
    {
        version: 35,
        up(db) {
            db.run(`CREATE TABLE tool_images (
                item_id TEXT NOT NULL REFERENCES stream_items(id) ON DELETE CASCADE,
                image_id TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                data BLOB NOT NULL,
                PRIMARY KEY (item_id, image_id)
            )`);
        },
    },
    {
        version: 36,
        up(db) {
            // The mode that asks the person was named `semi` and is `default` now: a chat stored with it, and a project that starts its new chats in it, are renamed.
            db.run("UPDATE chats SET mode = 'default' WHERE mode = 'semi'");
            db.run(
                "UPDATE projects SET settings = json_set(settings, '$.chatMode', 'default') WHERE json_extract(settings, '$.chatMode') = 'semi'"
            );
        },
    },
    {
        version: 37,
        up(db) {
            // The labels of a project and the labels its tasks carry (see `TaskLabel`). Names are unique in a project ignoring case: the domain compares them in Unicode
            // lower case (`labelKey`), the index is the net under it for the letters SQLite folds itself. Deleting a label or a task takes its links along. Every project
            // that exists gets `Blocked` (`BLOCKED_LABEL` and its color, written out here because a migration does not follow later changes of a constant: the one label with a
            // meaning of its own, the task waits for the person), made with an id of its own; a project made later gets it with the project.
            db.run(`
                CREATE TABLE task_labels (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    color TEXT NOT NULL
                );
                CREATE UNIQUE INDEX task_labels_name ON task_labels(project_id, name COLLATE NOCASE);
                CREATE TABLE task_label_links (
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    label_id TEXT NOT NULL REFERENCES task_labels(id) ON DELETE CASCADE,
                    PRIMARY KEY (task_id, label_id)
                );
                CREATE INDEX task_label_links_label ON task_label_links(label_id);
            `);

            for (const { id } of db.query('SELECT id FROM projects').all() as { id: string }[]) {
                db.query('INSERT INTO task_labels (id, project_id, name, color) VALUES (?, ?, ?, ?)').run(
                    newId('lbl'),
                    id,
                    'Blocked',
                    '#eb5757'
                );
            }
        },
    },
    {
        version: 38,
        up(db) {
            // References only: bytes remain in the attachments directory.
            db.run('ALTER TABLE runs ADD COLUMN next_attachments TEXT');
        },
    },
    {
        version: 39,
        up(db) {
            db.run('ALTER TABLE workspaces ADD COLUMN comparison_base TEXT');
        },
    },
    {
        version: 40,
        up(db) {
            db.run(`
                CREATE TABLE task_locations (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL,
                    path TEXT NOT NULL,
                    pr_url TEXT
                );
                CREATE INDEX task_locations_task ON task_locations(task_id);
            `);
        },
    },
    {
        version: 41,
        up(db) {
            // Workflow runs (see `WorkflowRun`): one row per execution of a script, its `agent()` calls and the lines it logged. A run belongs to the chat that started it
            // and goes with it; a call and a log line go with their run. `source` is the script as it was when the run started and is never rewritten, so a restart
            // evaluates the same text; it is read for the service only and is in no protocol type. `phases`, `args`, `result`, `limits` and `options` are JSON text, NULL where
            // there is none. `resumed_from` and the `replayed_from_*` pair name an earlier run and its call without a key: that run may be gone, as a fork's source may be.
            // `chats` of a call lists the worker chats in the order of the attempts; the chats are not linked by key: they are threads of the origin chat and are deleted
            // with it (`deleteChat`), which also removes their runs and streams.
            db.run(`
                CREATE TABLE workflow_runs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    origin_chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL,
                    phases TEXT NOT NULL,
                    source TEXT NOT NULL,
                    source_hash TEXT NOT NULL,
                    args TEXT,
                    state TEXT NOT NULL,
                    phase TEXT,
                    result TEXT,
                    error TEXT,
                    limits TEXT NOT NULL,
                    folder TEXT NOT NULL,
                    resumed_from TEXT,
                    recoveries INTEGER NOT NULL DEFAULT 0,
                    cancel_requested_at INTEGER,
                    notice TEXT NOT NULL DEFAULT 'pending',
                    created_at INTEGER NOT NULL,
                    started_at INTEGER,
                    finished_at INTEGER
                );
                CREATE INDEX workflow_runs_project ON workflow_runs(project_id, created_at);
                CREATE INDEX workflow_runs_origin ON workflow_runs(origin_chat_id, created_at);
                CREATE INDEX workflow_runs_state ON workflow_runs(state);

                CREATE TABLE workflow_calls (
                    run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
                    idx INTEGER NOT NULL,
                    cache_key TEXT NOT NULL,
                    label TEXT,
                    phase TEXT,
                    prompt TEXT NOT NULL,
                    options TEXT NOT NULL,
                    state TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    chats TEXT NOT NULL DEFAULT '[]',
                    result TEXT,
                    error TEXT,
                    replayed_from_run TEXT,
                    replayed_from_idx INTEGER,
                    created_at INTEGER NOT NULL,
                    started_at INTEGER,
                    finished_at INTEGER,
                    PRIMARY KEY (run_id, idx)
                );

                CREATE TABLE workflow_logs (
                    run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
                    seq INTEGER NOT NULL,
                    phase TEXT,
                    message TEXT NOT NULL,
                    at INTEGER NOT NULL,
                    PRIMARY KEY (run_id, seq)
                );
            `);

            // What marks a chat as a worker of a run (see `Chat.workflowRunId`): NULL for every chat that exists, written when the chat is made and never changed. A worker is a
            // thread of the chat that started the run, so it goes with that chat as its threads do; there is no key to the run.
            db.run(`
                ALTER TABLE chats ADD COLUMN workflow_run_id TEXT;
                ALTER TABLE chats ADD COLUMN workflow_call INTEGER;
                CREATE INDEX chats_workflow_run ON chats(workflow_run_id) WHERE workflow_run_id IS NOT NULL;
            `);
        },
    },
    {
        version: 42,
        up(db) {
            db.run(`
                CREATE TABLE thread_notices (
                    parent_chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    thread_id TEXT NOT NULL,
                    notice TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (parent_chat_id, thread_id)
                );
            `);
        },
    },
    {
        version: 43,
        up(db) {
            db.run(`
                ALTER TABLE chats ADD COLUMN completion TEXT;
                ALTER TABLE chats ADD COLUMN completion_pending INTEGER NOT NULL DEFAULT 0;
            `);
        },
    },
    {
        version: 44,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN autopilot_pending INTEGER NOT NULL DEFAULT 0');
        },
    },
    {
        version: 45,
        up(db) {
            db.run(`
                CREATE TABLE workflow_notice_receipts (
                    origin_chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    workflow_run_id TEXT NOT NULL,
                    PRIMARY KEY (origin_chat_id, workflow_run_id)
                );
            `);
        },
    },
    {
        version: 46,
        up(db) {
            db.run(`
                ALTER TABLE chats ADD COLUMN autopilot_streak_count INTEGER NOT NULL DEFAULT 0;
                ALTER TABLE chats ADD COLUMN autopilot_streak_tasks TEXT;
            `);
        },
    },
    {
        version: 47,
        up(db) {
            db.run(`
                ALTER TABLE chats ADD COLUMN completion_legacy_pending INTEGER NOT NULL DEFAULT 0;
                UPDATE chats SET completion_pending = 1, completion_legacy_pending = 1
                WHERE completion IS NULL AND completion_pending = 0 AND orchestrator_run_id IN (
                    SELECT id FROM runs WHERE status = 'succeeded' AND finished_at IS NOT NULL
                );
                WITH RECURSIVE tree(root, id) AS (
                    SELECT id, id FROM chats
                    UNION ALL
                    SELECT tree.root, child.id FROM tree JOIN chats child ON child.parent_chat_id = tree.id
                )
                UPDATE chats SET completion_legacy_pending = 0
                WHERE completion_legacy_pending = 1 AND EXISTS (
                    SELECT 1 FROM tree
                    JOIN chats member ON member.id = tree.id
                    LEFT JOIN runs run ON run.id = member.orchestrator_run_id
                    WHERE tree.root = chats.id AND (member.archived_at IS NULL OR member.id = tree.root)
                      AND (
                        (run.id IS NOT NULL AND run.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted'))
                        OR (member.queue IS NOT NULL AND json_array_length(member.queue) > 0)
                        OR member.queue_paused IS NOT NULL OR member.autopilot_pending = 1
                        OR EXISTS (SELECT 1 FROM thread_notices n WHERE n.parent_chat_id = member.id)
                        OR EXISTS (SELECT 1 FROM workflow_runs w WHERE w.origin_chat_id = member.id
                                   AND (w.state IN ('queued', 'running') OR w.notice = 'pending'))
                      )
                );
            `);
        },
    },
    {
        version: 48,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN intermediate_reply TEXT');
        },
    },
    {
        version: 49,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN side_chat INTEGER NOT NULL DEFAULT 0');
        },
    },
    {
        version: 50,
        up(db) {
            // The runs of a chat are the runs with its `chat_id` and every run whose `root_run_id` is one of those (`runsOfChat`), and nothing indexed either column, so each delete of a
            // chat read the whole `runs` table (three times, and once more for each run the foreign keys looked up): 28 ms a time with 15,000 runs, which is what made a delete of
            // 100 chats take 13 s of the daemon's event loop against 0.5 s with the indexes. A run's artifacts are set to no run when it is deleted (`artifacts.run_id`), which
            // read the whole `artifacts` table for each run in the same way, and so does `attachments.run_id` (its rows go with the run): 2 ms for each run with 30,000 attachments.
            // Each index is created only when missing, so a run of this migration on a database that has them is harmless.
            db.run(`
                CREATE INDEX IF NOT EXISTS runs_chat ON runs(chat_id) WHERE chat_id IS NOT NULL;
                CREATE INDEX IF NOT EXISTS runs_root ON runs(root_run_id);
                CREATE INDEX IF NOT EXISTS artifacts_run ON artifacts(run_id) WHERE run_id IS NOT NULL;
                CREATE INDEX IF NOT EXISTS attachments_run ON attachments(run_id) WHERE run_id IS NOT NULL;
            `);
        },
    },
    {
        version: 51,
        up(db) {
            db.run(`ALTER TABLE attachments ADD COLUMN annotation_draft_id TEXT;
                ALTER TABLE attachments ADD COLUMN annotation_retained INTEGER NOT NULL DEFAULT 0;
                CREATE INDEX attachments_annotation_draft ON attachments(annotation_draft_id) WHERE annotation_draft_id IS NOT NULL;
                CREATE TABLE annotation_draft_bindings (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    draft_id TEXT NOT NULL,
                    chat_id TEXT NOT NULL,
                    PRIMARY KEY (project_id, draft_id)
                );`);
        },
    },
    {
        version: 52,
        up(db) {
            db.run(`CREATE TABLE annotation_capture_pins (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                pin_id TEXT NOT NULL,
                draft_id TEXT NOT NULL,
                active INTEGER NOT NULL,
                image_id TEXT,
                touched_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (project_id, pin_id)
            );
            CREATE INDEX annotation_capture_pins_draft ON annotation_capture_pins(project_id, draft_id) WHERE active = 1;`);
        },
    },
    {
        version: 53,
        up(db) {
            db.run(`CREATE TABLE annotation_draft_state (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                draft_id TEXT NOT NULL,
                revision INTEGER NOT NULL,
                annotations TEXT NOT NULL,
                PRIMARY KEY (project_id, draft_id)
            );`);
        },
    },
    {
        version: 54,
        up(db) {
            db.run(
                'CREATE TABLE delegation_snapshots (chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE, profile TEXT NOT NULL)'
            );
        },
    },
    {
        version: 55,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN delegation_role TEXT');
        },
    },
    {
        version: 56,
        up(db) {
            db.run('ALTER TABLE tasks ADD COLUMN assignee_user_id TEXT');
        },
    },
    {
        version: 57,
        up(db) {
            db.run(
                "ALTER TABLE tasks ADD COLUMN priority TEXT CHECK(priority IN ('urgent','high','medium','low')); ALTER TABLE tasks ADD COLUMN estimate TEXT CHECK(estimate IN ('xs','s','m','l','xl'))"
            );
        },
    },
    {
        // Task attachments: a file a task holds is a row of `attachments` with `task_id`; `task_created_by` is the actor (JSON) who put it there.
        version: 58,
        up(db) {
            db.run(`ALTER TABLE attachments ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
                ALTER TABLE attachments ADD COLUMN task_created_by TEXT;
                CREATE INDEX attachments_task ON attachments(task_id) WHERE task_id IS NOT NULL;`);
        },
    },
    {
        // Which single user message is waiting to start a turn on an existing session. A Stop before a slot was granted can edit it without a fork.
        version: 59,
        up(db) {
            db.run('ALTER TABLE runs ADD COLUMN pending_edit_item_id TEXT');
        },
    },
    {
        version: 60,
        up(db) {
            db.run(`CREATE TABLE history_state (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
                epoch TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE history_changes (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(run_id, revision));`);
        },
    },
    {
        version: 61,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN fast INTEGER; ALTER TABLE runs ADD COLUMN fast INTEGER;');
        },
    },
    {
        version: 62,
        up(db) {
            db.run(`CREATE TABLE worktree_removal_journal (
                operation_id TEXT PRIMARY KEY,
                journal_id TEXT NOT NULL UNIQUE,
                fingerprint TEXT NOT NULL,
                project_id TEXT NOT NULL,
                workspace_id TEXT NOT NULL,
                folder_id TEXT NOT NULL,
                path TEXT NOT NULL,
                local_chat_ids TEXT NOT NULL,
                disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
                phase TEXT NOT NULL CHECK(phase IN ('prepared','admitted','removing','tree-removed','local-disposed','completed','refused','uncertain')),
                error TEXT
            )`);
        },
    },
    {
        version: 63,
        up(db) {
            // Older unfinished journals lack an attested native participant snapshot and remain manual reconciliation only.
            db.run('ALTER TABLE worktree_removal_journal ADD COLUMN native_snapshot TEXT');
        },
    },
    {
        version: 64,
        up(db) {
            db.run(`ALTER TABLE worktree_removal_journal ADD COLUMN removal_options TEXT;
                ALTER TABLE worktree_removal_journal ADD COLUMN branch_outcome TEXT NOT NULL DEFAULT 'not-requested'
                CHECK(branch_outcome IN ('not-requested','pending','deleting','deleted','not-attempted','failed','uncertain'));`);
        },
    },
    {
        version: 65,
        rebuildsTables: true,
        up(db) {
            db.run(`CREATE TABLE worktree_removal_journal_next (
                operation_id TEXT PRIMARY KEY, journal_id TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
                project_id TEXT NOT NULL, workspace_id TEXT NOT NULL, folder_id TEXT NOT NULL,
                path TEXT NOT NULL, local_chat_ids TEXT NOT NULL,
                disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete','keep')),
                phase TEXT NOT NULL CHECK(phase IN ('prepared','admitted','removing','tree-removed','local-disposed','completed','refused','uncertain')),
                error TEXT, native_snapshot TEXT, removal_options TEXT,
                branch_outcome TEXT NOT NULL DEFAULT 'not-requested'
                    CHECK(branch_outcome IN ('not-requested','pending','deleting','deleted','not-attempted','failed','uncertain')),
                origin_outcome TEXT NOT NULL DEFAULT 'not-requested'
                    CHECK(origin_outcome IN ('not-requested','pending','deleting','deleted','not-attempted','failed','uncertain')));
                INSERT INTO worktree_removal_journal_next SELECT *, 'not-requested' FROM worktree_removal_journal;
                DROP TABLE worktree_removal_journal;
                ALTER TABLE worktree_removal_journal_next RENAME TO worktree_removal_journal;`);
        },
    },
    {
        version: 66,
        rebuildsTables: true,
        up(db) {
            db.run(`
                ALTER TABLE chats ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE chats ADD COLUMN owner_user_id TEXT;
                CREATE INDEX chats_owner ON chats(project_id, owner_backend_id, owner_user_id);

                ALTER TABLE events ADD COLUMN owner_scoped INTEGER NOT NULL DEFAULT 0;
                ALTER TABLE events ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE events ADD COLUMN owner_user_id TEXT;
                UPDATE events SET owner_scoped = 1
                WHERE type IN (
                    'chat.upserted', 'chat.deleted', 'run.upserted',
                    'workflow.run.upserted', 'workflow.call.upserted',
                    'stream.item', 'stream.truncated',
                    'link.chatTask', 'link.runTask'
                ) OR (type = 'artifact.added' AND json_extract(data, '$.artifact.runId') IS NOT NULL);

                CREATE TABLE commands_next (
                    actor_key TEXT NOT NULL DEFAULT 'owner',
                    request_id TEXT NOT NULL,
                    result TEXT NOT NULL,
                    at INTEGER NOT NULL,
                    PRIMARY KEY (actor_key, request_id)
                );
                INSERT INTO commands_next (actor_key, request_id, result, at)
                SELECT 'owner', request_id, result, at FROM commands;
                DROP TABLE commands;
                ALTER TABLE commands_next RENAME TO commands;
            `);
        },
    },
    {
        version: 67,
        rebuildsTables: true,
        up(db) {
            db.run(`
                ALTER TABLE workspaces ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE workspaces ADD COLUMN owner_user_id TEXT;
                UPDATE workspaces
                SET
                    owner_backend_id = (
                        SELECT c.owner_backend_id FROM chats c
                        WHERE c.workspace_id = workspaces.id
                        ORDER BY c.created_at, c.id LIMIT 1
                    ),
                    owner_user_id = (
                        SELECT c.owner_user_id FROM chats c
                        WHERE c.workspace_id = workspaces.id
                        ORDER BY c.created_at, c.id LIMIT 1
                    )
                WHERE EXISTS (SELECT 1 FROM chats c WHERE c.workspace_id = workspaces.id);

                ALTER TABLE attachments ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE attachments ADD COLUMN owner_user_id TEXT;
                UPDATE attachments
                SET
                    owner_backend_id = (
                        SELECT c.owner_backend_id FROM chats c
                        WHERE c.id = COALESCE(attachments.chat_id, attachments.annotation_draft_id)
                    ),
                    owner_user_id = (
                        SELECT c.owner_user_id FROM chats c
                        WHERE c.id = COALESCE(attachments.chat_id, attachments.annotation_draft_id)
                    )
                WHERE COALESCE(chat_id, annotation_draft_id) IS NOT NULL;

                ALTER TABLE annotation_draft_bindings ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE annotation_draft_bindings ADD COLUMN owner_user_id TEXT;
                UPDATE annotation_draft_bindings
                SET
                    owner_backend_id = (SELECT c.owner_backend_id FROM chats c WHERE c.id = annotation_draft_bindings.chat_id),
                    owner_user_id = (SELECT c.owner_user_id FROM chats c WHERE c.id = annotation_draft_bindings.chat_id)
                WHERE chat_id <> '';

                ALTER TABLE annotation_capture_pins ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE annotation_capture_pins ADD COLUMN owner_user_id TEXT;
                UPDATE annotation_capture_pins
                SET
                    owner_backend_id = COALESCE(
                        (SELECT c.owner_backend_id FROM chats c WHERE c.id = annotation_capture_pins.draft_id),
                        (SELECT COALESCE(c.owner_backend_id, b.owner_backend_id) FROM annotation_draft_bindings b LEFT JOIN chats c ON c.id = b.chat_id WHERE b.project_id = annotation_capture_pins.project_id AND b.draft_id = annotation_capture_pins.draft_id)
                    ),
                    owner_user_id = COALESCE(
                        (SELECT c.owner_user_id FROM chats c WHERE c.id = annotation_capture_pins.draft_id),
                        (SELECT COALESCE(c.owner_user_id, b.owner_user_id) FROM annotation_draft_bindings b LEFT JOIN chats c ON c.id = b.chat_id WHERE b.project_id = annotation_capture_pins.project_id AND b.draft_id = annotation_capture_pins.draft_id)
                    )
                WHERE EXISTS (SELECT 1 FROM chats c WHERE c.id = annotation_capture_pins.draft_id)
                   OR EXISTS (SELECT 1 FROM annotation_draft_bindings b WHERE b.project_id = annotation_capture_pins.project_id AND b.draft_id = annotation_capture_pins.draft_id);

                ALTER TABLE annotation_draft_state ADD COLUMN owner_backend_id TEXT;
                ALTER TABLE annotation_draft_state ADD COLUMN owner_user_id TEXT;
                UPDATE annotation_draft_state
                SET
                    owner_backend_id = COALESCE(
                        (SELECT c.owner_backend_id FROM chats c WHERE c.id = annotation_draft_state.draft_id),
                        (SELECT COALESCE(c.owner_backend_id, b.owner_backend_id) FROM annotation_draft_bindings b LEFT JOIN chats c ON c.id = b.chat_id WHERE b.project_id = annotation_draft_state.project_id AND b.draft_id = annotation_draft_state.draft_id)
                    ),
                    owner_user_id = COALESCE(
                        (SELECT c.owner_user_id FROM chats c WHERE c.id = annotation_draft_state.draft_id),
                        (SELECT COALESCE(c.owner_user_id, b.owner_user_id) FROM annotation_draft_bindings b LEFT JOIN chats c ON c.id = b.chat_id WHERE b.project_id = annotation_draft_state.project_id AND b.draft_id = annotation_draft_state.draft_id)
                    )
                WHERE EXISTS (SELECT 1 FROM chats c WHERE c.id = annotation_draft_state.draft_id)
                   OR EXISTS (SELECT 1 FROM annotation_draft_bindings b WHERE b.project_id = annotation_draft_state.project_id AND b.draft_id = annotation_draft_state.draft_id);

                CREATE TABLE viewed_files_next (
                    project_id TEXT NOT NULL,
                    folder_id TEXT NOT NULL,
                    workspace_id TEXT NOT NULL,
                    actor_key TEXT NOT NULL DEFAULT 'owner',
                    scope_key TEXT NOT NULL,
                    path TEXT NOT NULL,
                    revision TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, folder_id, workspace_id, actor_key, scope_key, path)
                );
                INSERT INTO viewed_files_next (project_id, folder_id, workspace_id, actor_key, scope_key, path, revision, updated_at)
                SELECT project_id, folder_id, workspace_id, 'owner', scope_key, path, revision, updated_at FROM viewed_files;
                DROP TABLE viewed_files;
                ALTER TABLE viewed_files_next RENAME TO viewed_files;
                CREATE INDEX viewed_files_workspace ON viewed_files(workspace_id) WHERE workspace_id <> '';
            `);
        },
    },
    {
        version: 68,
        up(db) {
            db.run('ALTER TABLE chats ADD COLUMN autopilot_policy TEXT');
        },
    },
    {
        version: 69,
        up(db) {
            db.run(`
                CREATE TABLE chat_pull_requests (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    repo TEXT,
                    number INTEGER NOT NULL,
                    url TEXT NOT NULL,
                    branch TEXT,
                    folder_id TEXT,
                    source_chat_id TEXT,
                    provider TEXT,
                    created_at INTEGER NOT NULL,
                    triage_cycles INTEGER NOT NULL DEFAULT 0,
                    triage_fingerprint TEXT,
                    triage_paused_reason TEXT,
                    UNIQUE(chat_id, url)
                );
                CREATE INDEX chat_pull_requests_chat ON chat_pull_requests(chat_id, created_at);
            `);
        },
    },
    {
        version: 70,
        up(db) {
            db.run(`
                CREATE TABLE IF NOT EXISTS activity_collection (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    started_at INTEGER NOT NULL
                );
                INSERT OR IGNORE INTO activity_collection (id, started_at) VALUES (1, CAST(unixepoch('subsec') * 1000 AS INTEGER));
                CREATE TABLE IF NOT EXISTS activity_events (
                    id INTEGER PRIMARY KEY,
                    at INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    folder_id TEXT,
                    workspace_id TEXT,
                    workspace_ready INTEGER,
                    chat_id TEXT,
                    run_id TEXT,
                    task_id TEXT,
                    owner_backend_id TEXT,
                    owner_user_id TEXT,
                    data TEXT NOT NULL CHECK (json_valid(data))
                );
                CREATE INDEX IF NOT EXISTS activity_events_at ON activity_events(at);
            `);
        },
    },
    {
        version: 71,
        up(db) {
            db.run(`
                CREATE TABLE chat_read_meta (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    actor_key TEXT NOT NULL,
                    since INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, actor_key)
                );

                CREATE TABLE chat_read_state (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    actor_key TEXT NOT NULL,
                    target_key TEXT NOT NULL,
                    generation_id TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (actor_key, target_key)
                );
                CREATE INDEX chat_read_state_project_actor ON chat_read_state(project_id, actor_key);
                CREATE INDEX chat_read_state_chat ON chat_read_state(chat_id);

                CREATE TABLE composer_drafts (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    actor_key TEXT NOT NULL,
                    draft_key TEXT NOT NULL,
                    doc TEXT NOT NULL,
                    files TEXT NOT NULL,
                    reply TEXT,
                    revision INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (actor_key, draft_key)
                );
                CREATE INDEX composer_drafts_project_actor ON composer_drafts(project_id, actor_key);
                CREATE INDEX composer_drafts_chat ON composer_drafts(chat_id);

                CREATE TABLE new_chat_drafts (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    actor_key TEXT NOT NULL,
                    draft_id TEXT NOT NULL,
                    folder_id TEXT,
                    workspace TEXT,
                    doc TEXT NOT NULL,
                    files TEXT NOT NULL,
                    attachments TEXT NOT NULL,
                    reply TEXT,
                    engine TEXT,
                    model TEXT,
                    effort TEXT,
                    fast INTEGER,
                    task_id TEXT,
                    revision INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, actor_key, draft_id)
                );

                CREATE TABLE project_ui_order (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    actor_key TEXT NOT NULL,
                    worktree_order TEXT NOT NULL,
                    worktree_creations TEXT NOT NULL,
                    worktree_moves TEXT NOT NULL,
                    chat_order TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, actor_key)
                );
            `);
        },
    },
    {
        version: 72,
        up(db) {
            db.run(`
                CREATE TABLE agent_models_cache (
                    agent_id TEXT PRIMARY KEY,
                    models_json TEXT NOT NULL,
                    fetched_at INTEGER NOT NULL
                );
            `);
        },
    },
    {
        version: 73,
        up(db) {
            db.run(`
                CREATE TABLE task_events (
                    id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
                    actor TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    field TEXT,
                    from_value TEXT,
                    to_value TEXT,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX task_events_task_time ON task_events(task_id, created_at);
            `);
        },
    },
    {
        version: 74,
        up(db) {
            db.run('ALTER TABLE runs ADD COLUMN work_plan TEXT');
        },
    },
    {
        version: 75,
        up(db) {
            db.run(`
                ALTER TABLE chats ADD COLUMN run_timing TEXT;
                ALTER TABLE chats ADD COLUMN work_pending INTEGER NOT NULL DEFAULT 0;
                UPDATE chats
                SET run_timing = json_object(
                    'startedAt',
                    COALESCE(
                        (SELECT COALESCE(r.active_since, r.started_at, r.created_at) FROM runs r WHERE r.id = chats.orchestrator_run_id),
                        chats.updated_at
                    )
                )
                WHERE archived_at IS NULL
                  AND completion_pending = 1
                  AND orchestrator_run_id IS NOT NULL
                  AND EXISTS (
                      SELECT 1 FROM runs r
                      WHERE r.id = chats.orchestrator_run_id
                        AND r.status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
                  );
            `);
        },
    },
    {
        version: 76,
        up(db) {
            // Worktrees that were moved out of their place to be deleted (`domain/removedTrees.ts`). No reference to a space: its files are still to be deleted when the space is gone.
            db.run(`
                CREATE TABLE removed_trees (
                    id TEXT PRIMARY KEY,
                    folder TEXT NOT NULL,
                    path TEXT NOT NULL,
                    moved_to TEXT NOT NULL UNIQUE,
                    dev TEXT NOT NULL,
                    ino TEXT NOT NULL,
                    state TEXT NOT NULL,
                    at INTEGER NOT NULL
                );
            `);
        },
    },
    {
        version: 77,
        up(db) {
            // The Autopilot settings a run's agent was last told, so a turn can say that they changed.
            db.run('ALTER TABLE runs ADD COLUMN told_policy TEXT');
        },
    },
    {
        version: 78,
        up(db) {
            // What the work of a chat produced (`domain/chatOutputs.ts`). `target` says what a row names, so one file or address is one row whatever its title.
            db.run(`
                CREATE TABLE chat_outputs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    source_chat_id TEXT,
                    target TEXT NOT NULL,
                    output TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    UNIQUE(chat_id, target)
                );
            `);
        },
    },
    {
        version: 79,
        up(db) {
            // CI that a chat follows (`runs/ciRuns.ts`): what was last read of it, and what its agent was told.
            db.run(`
                CREATE TABLE chat_ci_runs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    source_chat_id TEXT,
                    target TEXT NOT NULL,
                    snapshot TEXT,
                    watch TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    UNIQUE(chat_id, target)
                );
            `);
        },
    },
    {
        version: 80,
        up(db) {
            // The images the agents of a chat generated, listed with its outputs. The bytes stay in `tool_images`, so an item that goes takes its row along.
            db.run(`
                CREATE TABLE chat_image_outputs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                    source_chat_id TEXT,
                    run_id TEXT NOT NULL,
                    item_id TEXT NOT NULL REFERENCES stream_items(id) ON DELETE CASCADE,
                    image_id TEXT NOT NULL,
                    mime_type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    folder_id TEXT,
                    path TEXT,
                    created_at INTEGER NOT NULL,
                    UNIQUE(chat_id, item_id, image_id)
                );
                CREATE INDEX chat_image_outputs_item ON chat_image_outputs(item_id);
            `);
        },
    },
    {
        version: 81,
        up(db) {
            db.run(`
                CREATE TABLE project_worktree_names (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    actor_key TEXT NOT NULL,
                    names TEXT NOT NULL,
                    revision INTEGER NOT NULL,
                    PRIMARY KEY (project_id, actor_key)
                );
            `);
        },
    },
    {
        version: 82,
        up(db) {
            // The countdown of the run's open question, JSON (see `Run.autoAnswer`).
            db.run('ALTER TABLE runs ADD COLUMN auto_answer TEXT');
        },
    },
    {
        version: 83,
        up(db) {
            db.run(`CREATE TABLE tool_image_sources (
                item_id TEXT NOT NULL REFERENCES stream_items(id) ON DELETE CASCADE,
                image_id TEXT NOT NULL,
                path TEXT NOT NULL,
                root TEXT NOT NULL,
                digest TEXT NOT NULL,
                identity TEXT NOT NULL,
                PRIMARY KEY (item_id, image_id)
            )`);
        },
    },
    {
        version: 84,
        up(db) {
            // The name and email of the members of a shared device, for the commits made for them (`db/memberProfiles.ts`).
            db.run(`CREATE TABLE member_profiles (
                backend_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                email TEXT NOT NULL,
                PRIMARY KEY (backend_id, user_id)
            )`);
        },
    },
    {
        version: 85,
        up(db) {
            // The activity journal becomes totals by day (`db/usage.ts`). `source_id` is the random name of this device's totals.
            db.run(`
                CREATE TABLE usage_source (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    source_id TEXT NOT NULL,
                    started_at INTEGER NOT NULL
                );
                INSERT INTO usage_source (id, source_id, started_at)
                    SELECT 1, lower(hex(randomblob(16))), started_at FROM activity_collection;
                CREATE TABLE usage_totals (
                    period TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    engine TEXT NOT NULL,
                    model TEXT NOT NULL,
                    input_tokens INTEGER NOT NULL,
                    cache_input_tokens INTEGER NOT NULL,
                    cache_read_tokens INTEGER NOT NULL,
                    output_tokens INTEGER NOT NULL,
                    cost_usd REAL NOT NULL,
                    chats INTEGER NOT NULL,
                    threads INTEGER NOT NULL,
                    messages INTEGER NOT NULL,
                    runs INTEGER NOT NULL,
                    worktrees INTEGER NOT NULL,
                    PRIMARY KEY (period, project_id, engine, model)
                ) WITHOUT ROWID;
                INSERT INTO usage_totals
                    SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch', 'localtime'), project_id,
                        CASE WHEN kind = 'run.usage' THEN COALESCE(json_extract(data, '$.engine'), '') ELSE '' END,
                        CASE WHEN kind = 'run.usage' THEN COALESCE(json_extract(data, '$.model'), '') ELSE '' END,
                        COALESCE(SUM(json_extract(data, '$.inputTokens')), 0),
                        COALESCE(SUM(json_extract(data, '$.cacheInputTokens')), 0),
                        COALESCE(SUM(json_extract(data, '$.cacheReadTokens')), 0),
                        COALESCE(SUM(json_extract(data, '$.outputTokens')), 0),
                        COALESCE(SUM(json_extract(data, '$.costUsd')), 0),
                        SUM(kind = 'chat.created'),
                        SUM(kind = 'chat.created' AND json_extract(data, '$.chatKind') IN ('thread', 'workflow')),
                        SUM(kind = 'chat.message'),
                        SUM(kind = 'run.created'),
                        SUM(kind = 'workspace.ready')
                    FROM activity_events
                    WHERE kind IN ('chat.created', 'chat.message', 'run.created', 'run.usage', 'workspace.ready')
                    GROUP BY 1, 2, 3, 4;
                DROP TABLE activity_events;
                DROP TABLE activity_collection;
            `);
        },
    },
    {
        version: 86,
        up(db) {
            // Partial indexes for non-message events so replay-cap checks and skipItems catch-ups never scan stream.item history.
            db.run(`
                CREATE INDEX IF NOT EXISTS events_non_item ON events(cursor) WHERE type <> 'stream.item';
                CREATE INDEX IF NOT EXISTS events_project_non_item ON events(project_id, cursor) WHERE type <> 'stream.item';
            `);
        },
    },
    {
        version: 87,
        up(db) {
            // Drafts of answered questions that a client brought back after the answer had deleted them.
            db.run(`
                DELETE FROM composer_drafts
                WHERE rowid IN (
                    WITH answered AS MATERIALIZED (
                        SELECT r.chat_id, 'question:' || r.chat_id || ':' || json_extract(s.body, '$.questionId') || ':' AS prefix
                        FROM runs r JOIN stream_items s ON s.run_id = r.id
                        WHERE r.chat_id IN (SELECT chat_id FROM composer_drafts WHERE draft_key GLOB 'question:*')
                            AND s.body GLOB '{"kind":"question"*'
                            AND json_extract(s.body, '$.answer') IS NOT NULL
                    )
                    SELECT d.rowid FROM composer_drafts d JOIN answered a ON a.chat_id = d.chat_id
                    WHERE instr(d.draft_key || ':', a.prefix) = 1
                );
            `);
        },
    },
    {
        version: 88,
        up(db) {
            const columns = new Set(
                (db.query('PRAGMA table_info(usage_totals)').all() as Array<{ name: string }>).map(
                    column => column.name
                )
            );
            if (!columns.has('pull_requests')) {
                db.run('ALTER TABLE usage_totals ADD COLUMN pull_requests INTEGER NOT NULL DEFAULT 0;');
            }
            if (!columns.has('agent_pull_requests')) {
                db.run('ALTER TABLE usage_totals ADD COLUMN agent_pull_requests INTEGER NOT NULL DEFAULT 0;');
            }
        },
    },
    {
        version: 89,
        up(db) {
            db.run(`
                ALTER TABLE chats ADD COLUMN automation_run_id TEXT;
                ALTER TABLE chats ADD COLUMN automation_step_id TEXT;
                CREATE INDEX chats_automation_run ON chats(automation_run_id) WHERE automation_run_id IS NOT NULL;

                CREATE TABLE automation_runs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    automation_name TEXT NOT NULL,
                    subject TEXT NOT NULL,
                    state TEXT NOT NULL,
                    snapshot TEXT NOT NULL,
                    trigger_data TEXT NOT NULL,
                    folder_id TEXT NOT NULL,
                    folder_path TEXT NOT NULL,
                    workspace_id TEXT,
                    worktree_path TEXT,
                    root_chat_id TEXT,
                    actor_backend_id TEXT,
                    actor_user_id TEXT,
                    work_ms INTEGER NOT NULL DEFAULT 0,
                    work_started_at INTEGER,
                    waiting_reason TEXT,
                    waiting_chat_id TEXT,
                    waiting_step_id TEXT,
                    result TEXT,
                    error TEXT,
                    cancel_requested_at INTEGER,
                    replaces_run_id TEXT,
                    runtime_state TEXT,
                    seq INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    started_at INTEGER,
                    finished_at INTEGER
                );
                CREATE INDEX automation_runs_project ON automation_runs(project_id, created_at DESC, id DESC);
                CREATE INDEX automation_runs_subject ON automation_runs(project_id, subject, created_at DESC, id DESC);
                CREATE INDEX automation_runs_state ON automation_runs(state);

                CREATE TABLE automation_steps (
                    run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
                    step_id TEXT NOT NULL,
                    idx INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    name TEXT,
                    state TEXT NOT NULL,
                    chat_id TEXT,
                    target_agent_id TEXT,
                    folder_path TEXT,
                    workspace_id TEXT,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    reminders INTEGER NOT NULL DEFAULT 0,
                    exit_code INTEGER,
                    result TEXT,
                    error TEXT,
                    log_path TEXT,
                    output_tail TEXT,
                    started_at INTEGER,
                    finished_at INTEGER,
                    PRIMARY KEY (run_id, step_id)
                );
                CREATE INDEX automation_steps_run_idx ON automation_steps(run_id, idx);

                CREATE TABLE automation_run_events (
                    run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
                    seq INTEGER NOT NULL,
                    type TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    at INTEGER NOT NULL,
                    PRIMARY KEY (run_id, seq)
                );
            `);
        },
    },
    {
        // A chat of the Automations account belongs to one Space. Those made before did not say which, so nobody opens them as the account's.
        version: 90,
        up(db) {
            for (const table of ['chats', 'events', 'workspaces', 'attachments'])
                db.run(`ALTER TABLE ${table} ADD COLUMN owner_space_id TEXT;`);
            db.run('ALTER TABLE automation_runs ADD COLUMN actor_space_id TEXT;');
        },
    },
    {
        // Tokens and cost of the steps of automations, and the runs Cloud started here: whose they are, and which it took back.
        version: 91,
        up(db) {
            db.run('ALTER TABLE automation_steps ADD COLUMN usage TEXT;');
            db.run(`
                CREATE TABLE automation_cloud_runs (
                    run_id TEXT PRIMARY KEY,
                    backend_id TEXT NOT NULL,
                    space_id TEXT,
                    stopped_at INTEGER,
                    created_at INTEGER NOT NULL
                );
            `);
        },
    },
    {
        // Who answered the questions of a run. `answer_id` is Cloud's, so an answer that it sends again is taken once.
        version: 92,
        up(db) {
            db.run(`
                CREATE TABLE automation_answers (
                    run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
                    question_id TEXT NOT NULL,
                    answer_id TEXT,
                    user_id TEXT,
                    user_name TEXT,
                    answered_at INTEGER NOT NULL,
                    PRIMARY KEY (run_id, question_id)
                );
            `);
        },
    },
    {
        // What each session of an agent has cost so far, so a turn after a restart is charged only what it added.
        version: 93,
        up(db) {
            db.run('ALTER TABLE runs ADD COLUMN session_cost TEXT;');
        },
    },
    {
        // What a connected service told the chats of a run, by Cloud's ID, so one that it sends again is taken once. `is_counted`: no person wrote in the chat since.
        version: 94,
        up(db) {
            db.run(`
                CREATE TABLE automation_messages (
                    run_id TEXT NOT NULL REFERENCES automation_runs(id) ON DELETE CASCADE,
                    message_id TEXT NOT NULL,
                    chat_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    commit_sha TEXT,
                    is_counted INTEGER NOT NULL DEFAULT 1,
                    at INTEGER NOT NULL,
                    PRIMARY KEY (run_id, message_id)
                );
                CREATE INDEX automation_messages_chat ON automation_messages (chat_id);
            `);
        },
    },
];
