/**
 * v45: generic organization-level resource access tables expanded to cover `machine` and `mcp` resources.
 */
export const ORGANIZATION_RESOURCE_ACCESS_V45_SCHEMA = `
    CREATE TABLE IF NOT EXISTS organization_resource_access (
        teamId TEXT NOT NULL REFERENCES teams(id),
        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
        resourceId TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('owner','admins','all','selected')),
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY(teamId, resourceType, resourceId)
    );
    CREATE INDEX IF NOT EXISTS organization_resource_access_resource ON organization_resource_access(resourceType, resourceId);
    CREATE TABLE IF NOT EXISTS organization_resource_members (
        teamId TEXT NOT NULL,
        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
        resourceId TEXT NOT NULL,
        userId TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY(teamId, resourceType, resourceId, userId),
        FOREIGN KEY(teamId, resourceType, resourceId) REFERENCES organization_resource_access(teamId, resourceType, resourceId) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS organization_resource_members_user ON organization_resource_members(teamId, userId);
    CREATE TABLE IF NOT EXISTS organization_resource_epochs (
        teamId TEXT NOT NULL,
        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
        resourceId TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        PRIMARY KEY(teamId, resourceType, resourceId)
    );
`;

/**
 * v45: organization-wide and Space-shared MCP servers (with encrypted static secrets) and per-user account toggle preferences.
 * `scopeKey` normalizes uniqueness identically across SQLite and PostgreSQL (`''` for organization-wide, `spaceId` for Space-scoped).
 */
export const MCP_SCHEMA = `
    CREATE TABLE IF NOT EXISTS organization_mcp_servers (
        id TEXT PRIMARY KEY,
        teamId TEXT NOT NULL REFERENCES teams(id),
        spaceId TEXT REFERENCES spaces(id),
        scopeKey TEXT NOT NULL,
        name TEXT NOT NULL,
        nameLower TEXT NOT NULL,
        transport TEXT NOT NULL CHECK(transport IN ('stdio','http')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        command TEXT,
        args TEXT,
        envEncrypted TEXT,
        envKeys TEXT,
        url TEXT,
        headersEncrypted TEXT,
        headerNames TEXT,
        hasBearerToken INTEGER NOT NULL DEFAULT 0 CHECK(hasBearerToken IN (0, 1)),
        createdByUserId TEXT NOT NULL REFERENCES users(id),
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        CHECK((spaceId IS NULL AND scopeKey = '') OR (spaceId IS NOT NULL AND scopeKey = spaceId)),
        UNIQUE(teamId, scopeKey, nameLower)
    );
    CREATE INDEX IF NOT EXISTS organization_mcp_servers_team ON organization_mcp_servers(teamId);
    CREATE INDEX IF NOT EXISTS organization_mcp_servers_space ON organization_mcp_servers(spaceId);
    CREATE TABLE IF NOT EXISTS user_mcp_preferences (
        userId TEXT NOT NULL REFERENCES users(id),
        serverId TEXT NOT NULL REFERENCES organization_mcp_servers(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY(userId, serverId)
    );
    CREATE INDEX IF NOT EXISTS user_mcp_preferences_server ON user_mcp_preferences(serverId);
`;

/**
 * v52: per-organization non-human service users (such as `automations`), linked to real rows in `users` and `memberships`.
 */
export const ORGANIZATION_SERVICE_USERS_SCHEMA = `
    CREATE TABLE IF NOT EXISTS organization_service_users (
        teamId TEXT NOT NULL REFERENCES teams(id),
        serviceKind TEXT NOT NULL CHECK(serviceKind IN ('automations')),
        userId TEXT NOT NULL UNIQUE REFERENCES users(id),
        PRIMARY KEY(teamId, serviceKind)
    );
`;

/**
 * v52: generic organization-level resource access policies (`automations`, `all`, `members`, `selected`).
 */
export const ORGANIZATION_RESOURCE_ACCESS_V52_SCHEMA = `
    CREATE TABLE IF NOT EXISTS organization_resource_access (
        teamId TEXT NOT NULL REFERENCES teams(id),
        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
        resourceId TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('automations','all','members','selected')),
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY(teamId, resourceType, resourceId)
    );
    CREATE INDEX IF NOT EXISTS organization_resource_access_resource ON organization_resource_access(resourceType, resourceId);
    CREATE TABLE IF NOT EXISTS organization_resource_members (
        teamId TEXT NOT NULL,
        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
        resourceId TEXT NOT NULL,
        userId TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY(teamId, resourceType, resourceId, userId),
        FOREIGN KEY(teamId, resourceType, resourceId) REFERENCES organization_resource_access(teamId, resourceType, resourceId) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS organization_resource_members_user ON organization_resource_members(teamId, userId);
    CREATE TABLE IF NOT EXISTS organization_resource_epochs (
        teamId TEXT NOT NULL,
        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),
        resourceId TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        PRIMARY KEY(teamId, resourceType, resourceId)
    );
`;
