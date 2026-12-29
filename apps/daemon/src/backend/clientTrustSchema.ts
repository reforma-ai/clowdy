/** v34: account client trust, persistent physical anchor, and session activity metadata. */
export const CLIENT_TRUST_SCHEMA = `
CREATE TABLE client_trust (
    id TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
    "createdAt" INTEGER NOT NULL, "approvedAt" INTEGER, epoch INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE client_trust_anchors (
    "userId" TEXT PRIMARY KEY REFERENCES users(id), "machineId" TEXT NOT NULL, "credentialHash" TEXT
);
CREATE TABLE client_trust_requests (
    id TEXT PRIMARY KEY, "clientId" TEXT NOT NULL UNIQUE REFERENCES client_trust(id),
    "expiresAt" INTEGER NOT NULL, "clientEpoch" INTEGER NOT NULL,
    hash TEXT, "issuerId" TEXT, "issuerEpoch" INTEGER, recovery INTEGER NOT NULL DEFAULT 0, "recoveryEmail" TEXT
);
CREATE TABLE session_metadata (id TEXT PRIMARY KEY, "userAgent" TEXT, name TEXT, "updatedAt" INTEGER NOT NULL, "platform" TEXT, "machineId" TEXT);
CREATE INDEX session_metadata_machine ON session_metadata("machineId");
INSERT INTO client_trust_anchors ("userId","machineId","credentialHash")
SELECT m."ownerUserId",m.id,(SELECT c.hash FROM credentials c WHERE json_extract(c.principal,'$.kind')='worker' AND json_extract(c.principal,'$.machineId')=m.id ORDER BY c.hash LIMIT 1)
FROM machines m WHERE m."revokedAt" IS NULL AND m.id=(
    SELECT first.id FROM machines first WHERE first."ownerUserId"=m."ownerUserId" AND first."revokedAt" IS NULL
    AND EXISTS (SELECT 1 FROM credentials c WHERE json_extract(c.principal,'$.kind')='worker' AND json_extract(c.principal,'$.machineId')=first.id)
    ORDER BY first."createdAt",first.id LIMIT 1
);
`;

/** v35: number matching is opt-in. Existing requests remain transferable code requests. */
export const CLIENT_NUMBER_MATCH_SCHEMA = `
ALTER TABLE client_trust_requests ADD COLUMN "matchNumber" TEXT;
ALTER TABLE client_trust_requests ADD COLUMN "matchAttempts" INTEGER NOT NULL DEFAULT 0;
`;

/** v36: identify code replacements without exposing a digest of the code. */
export const CLIENT_CODE_REVISION_SCHEMA = `
ALTER TABLE client_trust_requests ADD COLUMN "codeRevision" TEXT;
`;
