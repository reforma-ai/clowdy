/** The attributed history of a task: one row per creation, changed field, archive and restore. */
export const TASK_EVENTS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS task_events (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), actor TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('created','edited','archived','restored')), field TEXT, fromValue TEXT, toValue TEXT, createdAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS task_events_task ON task_events(taskId, createdAt);
`;

export const TASK_REFERENCES_SCHEMA = `CREATE TABLE IF NOT EXISTS task_references (taskId TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL, folderId TEXT, path TEXT, kind TEXT NOT NULL DEFAULT 'file' CHECK(kind IN ('file','url')), url TEXT, title TEXT, PRIMARY KEY(taskId, position), CHECK((kind='file' AND folderId IS NOT NULL AND path IS NOT NULL AND url IS NULL AND title IS NULL) OR (kind='url' AND folderId IS NULL AND path IS NULL AND url IS NOT NULL)));`;

/** Canonical task tables of the collaboration backend. A new database: there is no import of the execution daemon's tasks.
 * AI profile and assignment tables are additive: the existing human foreign key and backend v9 data remain intact.
 */
export const TASK_SCHEMA = `
    CREATE TABLE IF NOT EXISTS space_folders (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL, gitUrl TEXT, createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS machine_chats (
        id TEXT PRIMARY KEY,
        spaceId TEXT NOT NULL REFERENCES spaces(id),
        machineId TEXT NOT NULL REFERENCES machines(id),
        projectId TEXT NOT NULL DEFAULT '',
        ownerUserId TEXT NOT NULL REFERENCES users(id),
        runStatus TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS machine_chats_space_owner ON machine_chats(spaceId, ownerUserId, createdAt);
    CREATE INDEX IF NOT EXISTS machine_chats_machine ON machine_chats(machineId, projectId);
    CREATE TABLE IF NOT EXISTS task_spaces (spaceId TEXT PRIMARY KEY REFERENCES spaces(id), prefix TEXT NOT NULL, nextNumber INTEGER NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_statuses (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL, category TEXT NOT NULL CHECK(category IN ('backlog','todo','active','review','done','canceled')), position INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), number INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
        statusId TEXT NOT NULL REFERENCES task_statuses(id), parentId TEXT REFERENCES tasks(id), assigneeUserId TEXT REFERENCES users(id),
        createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, closedAt INTEGER, revision INTEGER NOT NULL,
        UNIQUE(spaceId, number));
    CREATE TABLE IF NOT EXISTS machine_chat_tasks (
        chatId TEXT NOT NULL REFERENCES machine_chats(id) ON DELETE CASCADE,
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        PRIMARY KEY(chatId, taskId)
    );
    CREATE TABLE IF NOT EXISTS space_ai_members (spaceId TEXT NOT NULL REFERENCES spaces(id), id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, instructions TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(spaceId,id));
    CREATE TABLE IF NOT EXISTS task_ai_assignees (taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, spaceId TEXT NOT NULL, memberId TEXT NOT NULL, FOREIGN KEY(spaceId,memberId) REFERENCES space_ai_members(spaceId,id));
    CREATE TABLE IF NOT EXISTS task_deps (taskId TEXT NOT NULL REFERENCES tasks(id), dependsOnId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(taskId, dependsOnId));
    CREATE TABLE IF NOT EXISTS task_labels (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL COLLATE NOCASE, color TEXT NOT NULL, UNIQUE(spaceId, name));
    CREATE TABLE IF NOT EXISTS task_label_links (taskId TEXT NOT NULL REFERENCES tasks(id), labelId TEXT NOT NULL REFERENCES task_labels(id), position INTEGER NOT NULL, PRIMARY KEY(taskId, labelId));
    ${TASK_REFERENCES_SCHEMA}
    CREATE TABLE IF NOT EXISTS task_comments (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), author TEXT NOT NULL, body TEXT NOT NULL, createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_locations (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), machineId TEXT NOT NULL REFERENCES machines(id), chatId TEXT NOT NULL, runId TEXT, path TEXT NOT NULL, prUrl TEXT);
    CREATE TABLE IF NOT EXISTS task_claims (
        id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), machineId TEXT NOT NULL REFERENCES machines(id), chatId TEXT NOT NULL, runId TEXT,
        actor TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','failed','released')), reason TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_archive (taskId TEXT PRIMARY KEY REFERENCES tasks(id), archivedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_comment_edits (commentId TEXT PRIMARY KEY REFERENCES task_comments(id), editedAt INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS task_claims_live ON task_claims(taskId) WHERE state IN ('pending','accepted');
    -- An ordinary local chat of a machine that works on a task: metadata only, private to the machine's owner, never a transcript.
    CREATE TABLE IF NOT EXISTS task_local_chats (
        taskId TEXT NOT NULL REFERENCES tasks(id), spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
        ownerUserId TEXT NOT NULL REFERENCES users(id), localChatId TEXT NOT NULL, runStatus TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY(taskId, machineId, localChatId));
    CREATE INDEX IF NOT EXISTS task_local_chats_chat ON task_local_chats(machineId, localChatId);
    CREATE TABLE IF NOT EXISTS task_attachments (
        id TEXT PRIMARY KEY,
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        mediaType TEXT NOT NULL,
        size INTEGER NOT NULL,
        createdAt INTEGER NOT NULL,
        createdBy TEXT NOT NULL,
        detachedAt INTEGER
    );
    CREATE INDEX IF NOT EXISTS task_attachments_task ON task_attachments(taskId, detachedAt, createdAt);
    ${TASK_EVENTS_SCHEMA}
`;

export const ATTACHMENT_DELETION_SCHEMA = `
    CREATE TABLE IF NOT EXISTS task_attachment_deletions (
        id TEXT PRIMARY KEY,
        teamId TEXT NOT NULL,
        size INTEGER NOT NULL,
        retryAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_attachment_deletions_team ON task_attachment_deletions(teamId);
    CREATE INDEX IF NOT EXISTS task_attachment_deletions_retry ON task_attachment_deletions(retryAt, id);
`;
