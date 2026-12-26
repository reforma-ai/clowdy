/** v37: persistent idempotency keys for deduplicating retried write requests. */
export const IDEMPOTENCY_SCHEMA = `
CREATE TABLE IF NOT EXISTS idempotency_keys (
    scope TEXT NOT NULL,
    "principalKey" TEXT NOT NULL,
    key TEXT NOT NULL,
    route TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    response TEXT NOT NULL,
    "createdAt" INTEGER NOT NULL,
    "expiresAt" INTEGER NOT NULL,
    PRIMARY KEY(scope, "principalKey", key)
);
CREATE INDEX IF NOT EXISTS idempotency_keys_expiry ON idempotency_keys("expiresAt");
`;
