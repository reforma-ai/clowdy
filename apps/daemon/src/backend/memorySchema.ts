/** Agent memory notes (schema 32). `subjectId` is a user ID for `personal` notes and a Space ID for `space` notes, so it carries no
 * foreign key; `author` is a `BackendActor` as JSON. Names are unique within one scope and subject.
 */
export const MEMORY_SCHEMA = `
    CREATE TABLE IF NOT EXISTS memory_notes (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('personal','space')), subjectId TEXT NOT NULL, name TEXT NOT NULL,
        description TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('user','feedback','project','reference')), body TEXT NOT NULL,
        revision INTEGER NOT NULL, author TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE(scope, subjectId, name));
`;
