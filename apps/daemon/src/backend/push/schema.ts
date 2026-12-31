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

/** Routing and ordering only, never notification text. Prepared before sending so late provider responses cannot overwrite a removal. */
export const PUSH_DELIVERIES_SCHEMA = `
    CREATE TABLE IF NOT EXISTS push_deliveries (
        credentialId TEXT NOT NULL REFERENCES push_registrations(credentialId) ON DELETE CASCADE,
        machineId TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
        chatId TEXT NOT NULL,
        revision INTEGER NOT NULL,
        active INTEGER NOT NULL CHECK(active IN (0,1)),
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY(credentialId,machineId,chatId)
    );
    CREATE INDEX IF NOT EXISTS push_deliveries_machine ON push_deliveries(machineId);
    CREATE TABLE IF NOT EXISTS push_sync_state (
        machineId TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL
    );
`;

/** v51: Web Push keys and subscriptions live independently of rotating browser access tokens. */
export const WEB_PUSH_SCHEMA = `
    CREATE TABLE IF NOT EXISTS web_push_keys (
        id INTEGER PRIMARY KEY CHECK(id=1),
        "publicKey" TEXT NOT NULL,
        "privateKey" TEXT NOT NULL,
        subject TEXT NOT NULL,
        "createdAt" INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS web_push_registrations (
        "sessionId" TEXT PRIMARY KEY REFERENCES browser_sessions(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        locale TEXT NOT NULL,
        scope TEXT NOT NULL,
        replies INTEGER NOT NULL,
        "completionSound" INTEGER NOT NULL,
        "attentionSound" INTEGER NOT NULL,
        "updatedAt" INTEGER NOT NULL
    );
`;
