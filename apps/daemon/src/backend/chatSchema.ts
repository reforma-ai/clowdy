/**
 * Portable Space folders, chats pinned to a machine, their routed commands and the durable transcript the machines report.
 * `chat_items` keeps the newest version of each stream item under a per-chat sequence (`chats.seq`), so a reader that stored a
 * sequence gets every change after it, in order; an item an edit removed stays as a tombstone (`body` NULL).
 */
export const CHAT_SCHEMA = `
    CREATE TABLE IF NOT EXISTS space_folders (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL, gitUrl TEXT, createdAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),
        visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), creatorUserId TEXT NOT NULL REFERENCES users(id),
        title TEXT NOT NULL, folderId TEXT REFERENCES space_folders(id), workspace TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','ready','failed')), error TEXT, runStatus TEXT,
        seq INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'default' CHECK(mode IN ('default','autopilot')));
    CREATE INDEX IF NOT EXISTS chats_pending ON chats(state) WHERE state='pending';
    CREATE TABLE IF NOT EXISTS chat_tasks (chatId TEXT NOT NULL REFERENCES chats(id), taskId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(chatId, taskId));
    CREATE TABLE IF NOT EXISTS chat_commands (
        chatId TEXT NOT NULL REFERENCES chats(id), actorUserId TEXT NOT NULL REFERENCES users(id), id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('create','send','cancel','edit','fork','respond')), text TEXT, requestId TEXT NOT NULL, createdAt INTEGER NOT NULL,
        PRIMARY KEY(chatId, actorUserId, id));
    CREATE TABLE IF NOT EXISTS chat_items (
        chatId TEXT NOT NULL REFERENCES chats(id), itemId TEXT NOT NULL, runId TEXT NOT NULL, itemSeq INTEGER NOT NULL,
        seq INTEGER NOT NULL, body TEXT, actorUserId TEXT REFERENCES users(id), PRIMARY KEY(chatId, itemId));
    CREATE INDEX IF NOT EXISTS chat_items_seq ON chat_items(chatId, seq);
    CREATE TABLE IF NOT EXISTS chat_fork_senders (
        chatId TEXT NOT NULL REFERENCES chats(id), itemSeq INTEGER NOT NULL, text TEXT NOT NULL,
        actorUserId TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(chatId, itemSeq, text));
`;

/** Durable intent/disposition foundation; no removal route is exposed until worker journaling exists. */
export const WORKTREE_REMOVAL_SCHEMA = `
    CREATE TABLE IF NOT EXISTS worktree_removal_operations (
        id TEXT PRIMARY KEY, backendId TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id),
        actorUserId TEXT NOT NULL REFERENCES users(id), disposition TEXT NOT NULL CHECK(disposition IN ('archive','delete')),
        state TEXT NOT NULL CHECK(state IN ('reserved','started','finalized','refused')), participants TEXT NOT NULL,
        fingerprint TEXT NOT NULL, scope TEXT NOT NULL, outcome TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS worktree_removal_reservations (
        chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id));
    CREATE TABLE IF NOT EXISTS backend_chat_dispositions (
        chatId TEXT PRIMARY KEY REFERENCES chats(id), operationId TEXT NOT NULL REFERENCES worktree_removal_operations(id),
        archivedAt INTEGER, deletedAt INTEGER, CHECK((archivedAt IS NOT NULL) != (deletedAt IS NOT NULL)));
`;
