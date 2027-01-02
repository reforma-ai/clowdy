/** v53: what each device last answered about being ready for automations, so a device that is away can still be shown with its age. */
export const AUTOMATION_DEVICE_CHECKS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS automation_device_checks (
        "teamId" TEXT NOT NULL REFERENCES teams(id),
        "machineId" TEXT NOT NULL REFERENCES machines(id),
        "spaceId" TEXT NOT NULL,
        report TEXT NOT NULL,
        "checkedAt" INTEGER NOT NULL,
        PRIMARY KEY("teamId", "machineId", "spaceId")
    );
`;

export const POSTGRES_AUTOMATION_DEVICE_CHECKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS "automation_device_checks" (
    "teamId" TEXT COLLATE "C" NOT NULL REFERENCES "teams"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "machineId" TEXT COLLATE "C" NOT NULL REFERENCES "machines"("id") DEFERRABLE INITIALLY IMMEDIATE,
    "spaceId" TEXT COLLATE "C" NOT NULL,
    "report" TEXT COLLATE "C" NOT NULL,
    "checkedAt" BIGINT NOT NULL,
    PRIMARY KEY("teamId", "machineId", "spaceId")
);
`;
