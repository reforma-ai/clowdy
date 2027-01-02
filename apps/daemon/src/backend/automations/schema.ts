/**
 * v54: automations with their versions and the next times of their schedules, the runs Cloud made of them, and the stops a device has yet to hear of.
 * `automation_versions.document` names devices, folders and roles by their IDs, and `names` has what they were called then.
 * `automation_stops` names no Space: a run is stopped on its device also after the Space is gone.
 * `automation_runs."askedAt"` is set while a run waits for a person, `"questionId"` is the card it asks with, `"askedIds"` the last ones it asked with, and `"answerId"` the answer to it that the device has yet to take.
 * `automation_runs."callKey"` names what a person is wanted for now, and `automation_calls` who is called, since when it is on their list (`since`, empty when it is not), whether their
 * phone shows it and what they took off. The list and the pushes read only these open rows, so old failures cost nothing.
 * `automation_task_triggers` has the conditions of the task triggers that work now, so a change of a task reads only these, and `broken` says that one could not do its work. `automation_runs."taskId"` is the task a run is about,
 * with no reference, since the run outlives it: `"taskKey"` and `"taskTitle"` are its last known words. `depth` is the place in a chain of runs that start each other and
 * `"causedBy"` the one before. `automation_chats` says which run a chat of a device belongs to, from its reports.
 * `automation_event_triggers` is the same for the events of connected services: `connectionId` has no reference, since the trigger outlives the connection. `automation_runs."subjectKey"` is what
 * the run is about, a task or something in a service, and `event` what came with it. `outsider` says that it does not come from the team for certain, and `automation_run_links` has the
 * addresses of the pull requests that a run reported, so what it opened in a service is known as its own.
 * v58: `automation_runs.checkout` is the commit that the run is about, as Cloud asked for it just before the start.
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
    CREATE TABLE IF NOT EXISTS automation_task_triggers (
        "automationId" TEXT NOT NULL REFERENCES automations(id),
        position INTEGER NOT NULL,
        "spaceId" TEXT NOT NULL REFERENCES spaces(id),
        conditions TEXT NOT NULL,
        broken INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY("automationId", position)
    );
    CREATE TABLE IF NOT EXISTS automation_event_triggers (
        "automationId" TEXT NOT NULL REFERENCES automations(id),
        position INTEGER NOT NULL,
        "spaceId" TEXT NOT NULL REFERENCES spaces(id),
        "connectionId" TEXT NOT NULL,
        event TEXT NOT NULL,
        conditions TEXT NOT NULL,
        who TEXT NOT NULL,
        broken INTEGER NOT NULL DEFAULT 0,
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
        "askedAt" INTEGER,
        "questionId" TEXT,
        "askedIds" TEXT,
        "answerId" TEXT,
        "callKey" TEXT,
        error TEXT,
        failure TEXT,
        note TEXT,
        "retryKey" TEXT,
        "cancelRequestedAt" INTEGER,
        "cancelledBy" TEXT,
        "createdAt" INTEGER NOT NULL,
        "startedAt" INTEGER,
        "finishedAt" INTEGER,
        revision INTEGER NOT NULL,
        "triggerWhen" TEXT,
        "taskId" TEXT,
        "taskKey" TEXT,
        "taskTitle" TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        "causedBy" TEXT,
        "subjectKey" TEXT,
        event TEXT,
        outsider INTEGER NOT NULL DEFAULT 0,
        checkout TEXT
    );
    CREATE TABLE IF NOT EXISTS automation_answers (
        id TEXT PRIMARY KEY,
        "runId" TEXT NOT NULL REFERENCES automation_runs(id),
        "questionId" TEXT NOT NULL,
        answer TEXT,
        "answeredBy" TEXT,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        "answeredAt" INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS automation_calls (
        "runId" TEXT NOT NULL REFERENCES automation_runs(id),
        "userId" TEXT NOT NULL REFERENCES users(id),
        since INTEGER,
        failed INTEGER NOT NULL,
        "pushAt" INTEGER,
        "pushedKey" TEXT,
        "shownAt" INTEGER,
        "dismissedKey" TEXT,
        PRIMARY KEY("runId", "userId")
    );
    CREATE TABLE IF NOT EXISTS automation_chats (
        "machineId" TEXT NOT NULL REFERENCES machines(id),
        "chatId" TEXT NOT NULL,
        "runId" TEXT NOT NULL REFERENCES automation_runs(id),
        PRIMARY KEY("machineId", "chatId")
    );
    CREATE TABLE IF NOT EXISTS automation_run_links (
        "runId" TEXT NOT NULL REFERENCES automation_runs(id),
        url TEXT NOT NULL,
        PRIMARY KEY("runId", url)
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
    CREATE INDEX IF NOT EXISTS automation_runs_task ON automation_runs ("taskId", position) WHERE "taskId" IS NOT NULL;
    CREATE INDEX IF NOT EXISTS automation_task_triggers_space ON automation_task_triggers ("spaceId");
    CREATE INDEX IF NOT EXISTS automation_runs_subject ON automation_runs ("subjectKey", position) WHERE "subjectKey" IS NOT NULL;
    CREATE INDEX IF NOT EXISTS automation_event_triggers_connection ON automation_event_triggers ("connectionId", event);
    CREATE INDEX IF NOT EXISTS automation_run_links_url ON automation_run_links (url);
    CREATE INDEX IF NOT EXISTS automation_chats_run ON automation_chats ("runId");
    CREATE UNIQUE INDEX IF NOT EXISTS automation_answers_first ON automation_answers ("runId", "questionId") WHERE state<>'not_taken';
    CREATE INDEX IF NOT EXISTS automation_answers_run ON automation_answers ("runId");
    CREATE INDEX IF NOT EXISTS automation_answers_waiting ON automation_answers ("runId") WHERE state='waiting';
    CREATE INDEX IF NOT EXISTS automation_calls_open ON automation_calls ("userId", failed, since) WHERE since IS NOT NULL;
    CREATE INDEX IF NOT EXISTS automation_calls_push ON automation_calls ("pushAt") WHERE "pushAt" IS NOT NULL;
    CREATE INDEX IF NOT EXISTS automation_calls_shown ON automation_calls ("userId", "shownAt") WHERE "shownAt" IS NOT NULL;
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
CREATE TABLE IF NOT EXISTS "automation_task_triggers" (
    "automationId" TEXT COLLATE "C" NOT NULL REFERENCES "automations"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "position" BIGINT NOT NULL,
    "spaceId" TEXT COLLATE "C" NOT NULL REFERENCES "spaces"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "conditions" TEXT COLLATE "C" NOT NULL,
    "broken" BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY("automationId", position)
);
CREATE TABLE IF NOT EXISTS "automation_event_triggers" (
    "automationId" TEXT COLLATE "C" NOT NULL REFERENCES "automations"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "position" BIGINT NOT NULL,
    "spaceId" TEXT COLLATE "C" NOT NULL REFERENCES "spaces"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "connectionId" TEXT COLLATE "C" NOT NULL,
    "event" TEXT COLLATE "C" NOT NULL,
    "conditions" TEXT COLLATE "C" NOT NULL,
    "who" TEXT COLLATE "C" NOT NULL,
    "broken" BIGINT NOT NULL DEFAULT 0,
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
    "askedAt" BIGINT,
    "questionId" TEXT COLLATE "C",
    "askedIds" TEXT COLLATE "C",
    "answerId" TEXT COLLATE "C",
    "callKey" TEXT COLLATE "C",
    "error" TEXT COLLATE "C",
    "failure" TEXT COLLATE "C",
    "note" TEXT COLLATE "C",
    "retryKey" TEXT COLLATE "C",
    "cancelRequestedAt" BIGINT,
    "cancelledBy" TEXT COLLATE "C",
    "createdAt" BIGINT NOT NULL,
    "startedAt" BIGINT,
    "finishedAt" BIGINT,
    "revision" BIGINT NOT NULL,
    "triggerWhen" TEXT COLLATE "C",
    "taskId" TEXT COLLATE "C",
    "taskKey" TEXT COLLATE "C",
    "taskTitle" TEXT COLLATE "C",
    "depth" BIGINT NOT NULL DEFAULT 1,
    "causedBy" TEXT COLLATE "C",
    "subjectKey" TEXT COLLATE "C",
    "event" TEXT COLLATE "C",
    "outsider" BIGINT NOT NULL DEFAULT 0,
    "checkout" TEXT COLLATE "C"
);
CREATE TABLE IF NOT EXISTS "automation_answers" (
    "id" TEXT COLLATE "C" PRIMARY KEY,
    "runId" TEXT COLLATE "C" NOT NULL REFERENCES "automation_runs"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "questionId" TEXT COLLATE "C" NOT NULL,
    "answer" TEXT COLLATE "C",
    "answeredBy" TEXT COLLATE "C",
    "source" TEXT COLLATE "C" NOT NULL,
    "state" TEXT COLLATE "C" NOT NULL,
    "answeredAt" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS "automation_calls" (
    "runId" TEXT COLLATE "C" NOT NULL REFERENCES "automation_runs"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "userId" TEXT COLLATE "C" NOT NULL REFERENCES "users"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "since" BIGINT,
    "failed" BIGINT NOT NULL,
    "pushAt" BIGINT,
    "pushedKey" TEXT COLLATE "C",
    "shownAt" BIGINT,
    "dismissedKey" TEXT COLLATE "C",
    PRIMARY KEY("runId", "userId")
);
CREATE TABLE IF NOT EXISTS "automation_chats" (
    "machineId" TEXT COLLATE "C" NOT NULL REFERENCES "machines"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "chatId" TEXT COLLATE "C" NOT NULL,
    "runId" TEXT COLLATE "C" NOT NULL REFERENCES "automation_runs"("id") DEFERRABLE INITIALLY IMMEDIATE,
    PRIMARY KEY("machineId", "chatId")
);
CREATE TABLE IF NOT EXISTS "automation_run_links" (
    "runId" TEXT COLLATE "C" NOT NULL REFERENCES "automation_runs"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "url" TEXT COLLATE "C" NOT NULL,
    PRIMARY KEY("runId", url)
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
CREATE INDEX IF NOT EXISTS automation_runs_task ON automation_runs ("taskId", position) WHERE "taskId" IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_task_triggers_space ON automation_task_triggers ("spaceId");
CREATE INDEX IF NOT EXISTS automation_runs_subject ON automation_runs ("subjectKey", position) WHERE "subjectKey" IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_event_triggers_connection ON automation_event_triggers ("connectionId", event);
CREATE INDEX IF NOT EXISTS automation_run_links_url ON automation_run_links (url);
CREATE INDEX IF NOT EXISTS automation_chats_run ON automation_chats ("runId");
CREATE UNIQUE INDEX IF NOT EXISTS automation_answers_first ON automation_answers ("runId", "questionId") WHERE state<>'not_taken';
CREATE INDEX IF NOT EXISTS automation_answers_run ON automation_answers ("runId");
CREATE INDEX IF NOT EXISTS automation_answers_waiting ON automation_answers ("runId") WHERE state='waiting';
CREATE INDEX IF NOT EXISTS automation_calls_open ON automation_calls ("userId", failed, since) WHERE since IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_calls_push ON automation_calls ("pushAt") WHERE "pushAt" IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_calls_shown ON automation_calls ("userId", "shownAt") WHERE "shownAt" IS NOT NULL;
`;
