/**
 * v48: the phones that take pushes. A row lives and dies with the credential of its session, so every way of ending one takes it away.
 */
export const PUSH_SCHEMA = `
    CREATE TABLE IF NOT EXISTS push_registrations (
        credentialId TEXT PRIMARY KEY REFERENCES credential_lifecycle(id) ON DELETE CASCADE,
        platform TEXT NOT NULL CHECK(platform IN ('android','ios')),
        appId TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        locale TEXT NOT NULL,
        scope TEXT NOT NULL,
        replies INTEGER NOT NULL,
        completionSound INTEGER NOT NULL,
        attentionSound INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
    );
`;

/** v49: old phone registrations keep FCM's plain notification until the app registers its drawing capability. */
export const PUSH_STATUS_SCHEMA = `
    ALTER TABLE push_registrations ADD COLUMN drawsStatus INTEGER NOT NULL DEFAULT 0 CHECK(drawsStatus IN (0,1));
`;
