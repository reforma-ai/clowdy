/**
 * Machines paired with the backend, who may use them, the Spaces they act in, one-time pairing codes and durable requests.
 * `machineKey` is the worker's persistent local identity: the same worker re-pairing keeps its machine.
 */
export const MACHINE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS machines (
        id TEXT PRIMARY KEY, machineKey TEXT NOT NULL UNIQUE, name TEXT NOT NULL, ownerUserId TEXT NOT NULL REFERENCES users(id),
        platform TEXT NOT NULL CHECK(platform IN ('linux','darwin','windows')), arch TEXT NOT NULL,
        teamId TEXT REFERENCES teams(id), restricted INTEGER NOT NULL DEFAULT 0, capabilities TEXT, lastSeenAt INTEGER,
        createdAt INTEGER NOT NULL, revokedAt INTEGER);
    CREATE TABLE IF NOT EXISTS machine_users (machineId TEXT NOT NULL REFERENCES machines(id), userId TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(machineId, userId));
    CREATE TABLE IF NOT EXISTS machine_grants (machineId TEXT NOT NULL REFERENCES machines(id), spaceId TEXT NOT NULL REFERENCES spaces(id), PRIMARY KEY(machineId, spaceId));
    CREATE TABLE IF NOT EXISTS pairings (hash TEXT PRIMARY KEY, ownerUserId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS machine_requests (
        id TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id), requesterUserId TEXT NOT NULL REFERENCES users(id),
        op TEXT NOT NULL, payload TEXT NOT NULL, spaceId TEXT REFERENCES spaces(id), chatId TEXT, runId TEXT,
        state TEXT NOT NULL CHECK(state IN ('pending','delivered','accepted','completed','failed','expired')),
        result TEXT, error TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
        seq INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(machineId, requesterUserId, id));
    CREATE INDEX IF NOT EXISTS machine_requests_open ON machine_requests(machineId, state);
`;

/**
 * v21: an owner's explicit full-workspace grants, one per member, bound to the Organization the machine was shared with. Separate
 * from `machine_users` and `machine_grants`, which never confer it. Removed rows are gone for good (the audit keeps the history),
 * so restoring a share or membership restores no grant. Created without IF NOT EXISTS, so a clash fails the upgrade.
 */
export const MACHINE_WORKSPACE_SCHEMA = `
    CREATE TABLE machine_workspace_grants (
        machineId TEXT NOT NULL REFERENCES machines(id), userId TEXT NOT NULL REFERENCES users(id),
        teamId TEXT NOT NULL REFERENCES teams(id), grantedByUserId TEXT NOT NULL REFERENCES users(id),
        grantedAt INTEGER NOT NULL, confirmation TEXT NOT NULL, PRIMARY KEY(machineId, userId));
    CREATE INDEX machine_workspace_grants_user ON machine_workspace_grants(userId);
`;

/** Transactional epochs invalidate live sessions even when access is restored between checks. */
export const MACHINE_WORKSPACE_EPOCH_SCHEMA = `
    CREATE TABLE workspace_grant_epochs (machineId TEXT NOT NULL, userId TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(machineId,userId));
    CREATE TABLE workspace_user_epochs (userId TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
    CREATE TRIGGER workspace_grant_deleted AFTER DELETE ON machine_workspace_grants BEGIN
        INSERT INTO workspace_grant_epochs VALUES (OLD.machineId, OLD.userId, 1)
        ON CONFLICT(machineId,userId) DO UPDATE SET epoch=epoch+1;
    END;
    CREATE TRIGGER workspace_user_disabled AFTER UPDATE OF disabledAt ON users
    WHEN OLD.disabledAt IS NULL AND NEW.disabledAt IS NOT NULL BEGIN
        INSERT INTO workspace_user_epochs VALUES (NEW.id, 1)
        ON CONFLICT(userId) DO UPDATE SET epoch=epoch+1;
    END;
`;
