/**
 * v57: the services an Organization has connected, and the events that came from them. `"values"` has everything that was given to connect, encrypted by `BackendSecretBox`. `event` is what
 * the module read, until its work is done, and then the row only says that this delivery and this body were here. `"tryAt"` is when that work goes on, and empty once it is done.
 * v58: `"accountKey"` is the account in a service whose events all come to one address. It finds the connection of an event, and keeps an account to one Organization.
 */
export const INTEGRATIONS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS integration_connections (
        id TEXT PRIMARY KEY,
        "teamId" TEXT NOT NULL REFERENCES teams(id),
        service TEXT NOT NULL,
        name TEXT NOT NULL,
        "nameKey" TEXT NOT NULL,
        account TEXT NOT NULL,
        address TEXT NOT NULL,
        "values" TEXT NOT NULL,
        "createdAt" INTEGER NOT NULL,
        "lastEventAt" INTEGER,
        "accountKey" TEXT
    );
    CREATE TABLE IF NOT EXISTS integration_events (
        "connectionId" TEXT NOT NULL REFERENCES integration_connections(id),
        position INTEGER NOT NULL,
        "deliveryId" TEXT NOT NULL,
        "bodyHash" TEXT NOT NULL,
        "subjectId" TEXT NOT NULL,
        event TEXT,
        "receivedAt" INTEGER NOT NULL,
        "tryAt" INTEGER,
        PRIMARY KEY("connectionId", position)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS integration_connections_name ON integration_connections ("teamId", "nameKey");
    CREATE UNIQUE INDEX IF NOT EXISTS integration_connections_account ON integration_connections (service, "accountKey") WHERE "accountKey" IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS integration_events_delivery ON integration_events ("connectionId", "deliveryId");
    CREATE UNIQUE INDEX IF NOT EXISTS integration_events_body ON integration_events ("connectionId", "bodyHash");
    CREATE INDEX IF NOT EXISTS integration_events_open ON integration_events ("connectionId", "subjectId", position) WHERE "tryAt" IS NOT NULL;
    CREATE INDEX IF NOT EXISTS integration_events_received ON integration_events ("receivedAt");
`;

export const POSTGRES_INTEGRATIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS "integration_connections" (
    "id" TEXT COLLATE "C" PRIMARY KEY,
    "teamId" TEXT COLLATE "C" NOT NULL REFERENCES "teams"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "service" TEXT COLLATE "C" NOT NULL,
    "name" TEXT COLLATE "C" NOT NULL,
    "nameKey" TEXT COLLATE "C" NOT NULL,
    "account" TEXT COLLATE "C" NOT NULL,
    "address" TEXT COLLATE "C" NOT NULL,
    "values" TEXT COLLATE "C" NOT NULL,
    "createdAt" BIGINT NOT NULL,
    "lastEventAt" BIGINT,
    "accountKey" TEXT COLLATE "C"
);
CREATE TABLE IF NOT EXISTS "integration_events" (
    "connectionId" TEXT COLLATE "C" NOT NULL REFERENCES "integration_connections"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "position" BIGINT NOT NULL,
    "deliveryId" TEXT COLLATE "C" NOT NULL,
    "bodyHash" TEXT COLLATE "C" NOT NULL,
    "subjectId" TEXT COLLATE "C" NOT NULL,
    "event" TEXT COLLATE "C",
    "receivedAt" BIGINT NOT NULL,
    "tryAt" BIGINT,
    PRIMARY KEY("connectionId", position)
);
CREATE UNIQUE INDEX IF NOT EXISTS integration_connections_name ON integration_connections ("teamId", "nameKey");
CREATE UNIQUE INDEX IF NOT EXISTS integration_connections_account ON integration_connections (service, "accountKey") WHERE "accountKey" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS integration_events_delivery ON integration_events ("connectionId", "deliveryId");
CREATE UNIQUE INDEX IF NOT EXISTS integration_events_body ON integration_events ("connectionId", "bodyHash");
CREATE INDEX IF NOT EXISTS integration_events_open ON integration_events ("connectionId", "subjectId", position) WHERE "tryAt" IS NOT NULL;
CREATE INDEX IF NOT EXISTS integration_events_received ON integration_events ("receivedAt");
`;
