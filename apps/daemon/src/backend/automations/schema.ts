/**
 * v54: automations with their versions and the next times of their schedules, the runs Cloud made of them, and the stops a device has yet to hear of.
 * `automation_versions.document` names devices, folders and roles by their IDs, and `names` has what they were called then.
 * `automation_stops` names no Space: a run is stopped on its device also after the Space is gone.
 * `automation_spaces` has the two numbers a client asks for to see what changed. `automation_runs.position` is the number a run was made at.
 */
export const AUTOMATIONS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS automations (
        id TEXT PRIMARY KEY,
        "spaceId" TEXT NOT NULL REFERENCES spaces(id),
        name TEXT NOT NULL,
        "nameKey" TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        version INTEGER NOT NULL,
        "verifiedVersion" INTEGER,
        "createdAt" INTEGER NOT NULL,
        "updatedAt" INTEGER NOT NULL,
        "updatedBy" TEXT NOT NULL,
        "deletedAt" INTEGER
    );
    CREATE TABLE IF NOT EXISTS automation_versions (
        "automationId" TEXT NOT NULL REFERENCES automations(id),
        version INTEGER NOT NULL,
        document TEXT NOT NULL,
        names TEXT NOT NULL,
        "savedAt" INTEGER NOT NULL,
        "savedBy" TEXT NOT NULL,
        "verifiedAt" INTEGER,
        "verifiedBy" TEXT,
        "fromVersion" INTEGER,
        PRIMARY KEY("automationId", version)
    );
    CREATE TABLE IF NOT EXISTS automation_schedules (
        "automationId" TEXT NOT NULL REFERENCES automations(id),
        position INTEGER NOT NULL,
        schedule TEXT NOT NULL,
        "nextAt" INTEGER NOT NULL,
        PRIMARY KEY("automationId", position)
    );
    CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        "spaceId" TEXT NOT NULL REFERENCES spaces(id),
        "automationId" TEXT NOT NULL REFERENCES automations(id),
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        version INTEGER NOT NULL,
        "machineId" TEXT NOT NULL REFERENCES machines(id),
        "folderId" TEXT,
        state TEXT NOT NULL,
        "triggerType" TEXT NOT NULL,
        "plannedAt" INTEGER NOT NULL,
        "startedBy" TEXT,
        "againOf" TEXT,
        "stepsTotal" INTEGER NOT NULL,
        "waitSince" INTEGER,
        "waitReason" TEXT,
        "waitText" TEXT,
        "startUntil" INTEGER,
        "nextTryAt" INTEGER,
        "sentAt" INTEGER,
        "takenAt" INTEGER,
        "deviceSeq" INTEGER NOT NULL,
        report TEXT,
        "reportedAt" INTEGER,
        error TEXT,
        failure TEXT,
        note TEXT,
        "retryKey" TEXT,
        "cancelRequestedAt" INTEGER,
        "cancelledBy" TEXT,
        "createdAt" INTEGER NOT NULL,
        "startedAt" INTEGER,
        "finishedAt" INTEGER,
        revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_stops (
        "runId" TEXT PRIMARY KEY,
        "machineId" TEXT NOT NULL REFERENCES machines(id),
        reason TEXT NOT NULL,
        "requestedAt" INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_spaces (
        "spaceId" TEXT PRIMARY KEY REFERENCES spaces(id),
        automations INTEGER NOT NULL,
        runs INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS automations_name ON automations ("spaceId", "nameKey") WHERE "deletedAt" IS NULL;
    CREATE INDEX IF NOT EXISTS automation_schedules_next ON automation_schedules ("nextAt");
    CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_space ON automation_runs ("spaceId", position);
    CREATE INDEX IF NOT EXISTS automation_runs_automation ON automation_runs ("automationId", position);
    CREATE INDEX IF NOT EXISTS automation_runs_open ON automation_runs ("machineId") WHERE "finishedAt" IS NULL;
    CREATE INDEX IF NOT EXISTS automation_runs_finished ON automation_runs ("finishedAt");
`;

export const POSTGRES_AUTOMATIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS "automations" (
    "id" TEXT COLLATE "C" PRIMARY KEY,
    "spaceId" TEXT COLLATE "C" NOT NULL REFERENCES "spaces"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "name" TEXT COLLATE "C" NOT NULL,
    "nameKey" TEXT COLLATE "C" NOT NULL,
    "enabled" BIGINT NOT NULL,
    "version" BIGINT NOT NULL,
    "verifiedVersion" BIGINT,
    "createdAt" BIGINT NOT NULL,
    "updatedAt" BIGINT NOT NULL,
    "updatedBy" TEXT COLLATE "C" NOT NULL,
    "deletedAt" BIGINT
);
CREATE TABLE IF NOT EXISTS "automation_versions" (
    "automationId" TEXT COLLATE "C" NOT NULL REFERENCES "automations"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "version" BIGINT NOT NULL,
    "document" TEXT COLLATE "C" NOT NULL,
    "names" TEXT COLLATE "C" NOT NULL,
    "savedAt" BIGINT NOT NULL,
    "savedBy" TEXT COLLATE "C" NOT NULL,
    "verifiedAt" BIGINT,
    "verifiedBy" TEXT COLLATE "C",
    "fromVersion" BIGINT,
    PRIMARY KEY("automationId", version)
);
CREATE TABLE IF NOT EXISTS "automation_schedules" (
    "automationId" TEXT COLLATE "C" NOT NULL REFERENCES "automations"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "position" BIGINT NOT NULL,
    "schedule" TEXT COLLATE "C" NOT NULL,
    "nextAt" BIGINT NOT NULL,
    PRIMARY KEY("automationId", position)
);
CREATE TABLE IF NOT EXISTS "automation_runs" (
    "id" TEXT COLLATE "C" PRIMARY KEY,
    "spaceId" TEXT COLLATE "C" NOT NULL REFERENCES "spaces"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "automationId" TEXT COLLATE "C" NOT NULL REFERENCES "automations"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "position" BIGINT NOT NULL,
    "name" TEXT COLLATE "C" NOT NULL,
    "version" BIGINT NOT NULL,
    "machineId" TEXT COLLATE "C" NOT NULL REFERENCES "machines"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "folderId" TEXT COLLATE "C",
    "state" TEXT COLLATE "C" NOT NULL,
    "triggerType" TEXT COLLATE "C" NOT NULL,
    "plannedAt" BIGINT NOT NULL,
    "startedBy" TEXT COLLATE "C",
    "againOf" TEXT COLLATE "C",
    "stepsTotal" BIGINT NOT NULL,
    "waitSince" BIGINT,
    "waitReason" TEXT COLLATE "C",
    "waitText" TEXT COLLATE "C",
    "startUntil" BIGINT,
    "nextTryAt" BIGINT,
    "sentAt" BIGINT,
    "takenAt" BIGINT,
    "deviceSeq" BIGINT NOT NULL,
    "report" TEXT COLLATE "C",
    "reportedAt" BIGINT,
    "error" TEXT COLLATE "C",
    "failure" TEXT COLLATE "C",
    "note" TEXT COLLATE "C",
    "retryKey" TEXT COLLATE "C",
    "cancelRequestedAt" BIGINT,
    "cancelledBy" TEXT COLLATE "C",
    "createdAt" BIGINT NOT NULL,
    "startedAt" BIGINT,
    "finishedAt" BIGINT,
    "revision" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS "automation_stops" (
    "runId" TEXT COLLATE "C" PRIMARY KEY,
    "machineId" TEXT COLLATE "C" NOT NULL REFERENCES "machines"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "reason" TEXT COLLATE "C" NOT NULL,
    "requestedAt" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS "automation_spaces" (
    "spaceId" TEXT COLLATE "C" PRIMARY KEY REFERENCES "spaces"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "automations" BIGINT NOT NULL,
    "runs" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS automations_name ON automations ("spaceId", "nameKey") WHERE "deletedAt" IS NULL;
CREATE INDEX IF NOT EXISTS automation_schedules_next ON automation_schedules ("nextAt");
CREATE UNIQUE INDEX IF NOT EXISTS automation_runs_space ON automation_runs ("spaceId", position);
CREATE INDEX IF NOT EXISTS automation_runs_automation ON automation_runs ("automationId", position);
CREATE INDEX IF NOT EXISTS automation_runs_open ON automation_runs ("machineId") WHERE "finishedAt" IS NULL;
CREATE INDEX IF NOT EXISTS automation_runs_finished ON automation_runs ("finishedAt");
`;
