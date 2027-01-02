/** Schema 58 emitted by BackendStore and BackendGitHub; never derived from an input snapshot. */
export const SQLITE_SCHEMA = [
    {
        type: 'table',
        name: 'client_trust',
        tbl_name: 'client_trust',
        sql: 'CREATE TABLE client_trust (\n    id TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,\n    "createdAt" INTEGER NOT NULL, "approvedAt" INTEGER, epoch INTEGER NOT NULL DEFAULT 0\n)',
    },
    {
        type: 'table',
        name: 'client_trust_anchors',
        tbl_name: 'client_trust_anchors',
        sql: 'CREATE TABLE client_trust_anchors (\n    "userId" TEXT PRIMARY KEY REFERENCES users(id), "machineId" TEXT NOT NULL, "credentialHash" TEXT\n)',
    },
    {
        type: 'table',
        name: 'client_trust_requests',
        tbl_name: 'client_trust_requests',
        sql: 'CREATE TABLE client_trust_requests (\n    id TEXT PRIMARY KEY, "clientId" TEXT NOT NULL UNIQUE REFERENCES client_trust(id),\n    "expiresAt" INTEGER NOT NULL, "clientEpoch" INTEGER NOT NULL,\n    hash TEXT, "issuerId" TEXT, "issuerEpoch" INTEGER, recovery INTEGER NOT NULL DEFAULT 0, "recoveryEmail" TEXT\n, "matchNumber" TEXT, "matchAttempts" INTEGER NOT NULL DEFAULT 0, "codeRevision" TEXT)',
    },
    {
        type: 'table',
        name: 'session_metadata',
        tbl_name: 'session_metadata',
        sql: 'CREATE TABLE session_metadata (id TEXT PRIMARY KEY, "userAgent" TEXT, name TEXT, "updatedAt" INTEGER NOT NULL, "platform" TEXT, "machineId" TEXT)',
    },
    {
        type: 'index',
        name: 'session_metadata_machine',
        tbl_name: 'session_metadata',
        sql: 'CREATE INDEX session_metadata_machine ON session_metadata("machineId")',
    },
    {
        type: 'index',
        name: 'automation_answers_first',
        tbl_name: 'automation_answers',
        sql: 'CREATE UNIQUE INDEX automation_answers_first ON automation_answers ("runId", "questionId") WHERE state<>\'not_taken\'',
    },
    {
        type: 'index',
        name: 'automation_answers_run',
        tbl_name: 'automation_answers',
        sql: 'CREATE INDEX automation_answers_run ON automation_answers ("runId")',
    },
    {
        type: 'index',
        name: 'automation_answers_waiting',
        tbl_name: 'automation_answers',
        sql: 'CREATE INDEX automation_answers_waiting ON automation_answers ("runId") WHERE state=\'waiting\'',
    },
    {
        type: 'index',
        name: 'automation_calls_open',
        tbl_name: 'automation_calls',
        sql: 'CREATE INDEX automation_calls_open ON automation_calls ("userId", failed, since) WHERE since IS NOT NULL',
    },
    {
        type: 'index',
        name: 'automation_calls_push',
        tbl_name: 'automation_calls',
        sql: 'CREATE INDEX automation_calls_push ON automation_calls ("pushAt") WHERE "pushAt" IS NOT NULL',
    },
    {
        type: 'index',
        name: 'automation_calls_shown',
        tbl_name: 'automation_calls',
        sql: 'CREATE INDEX automation_calls_shown ON automation_calls ("userId", "shownAt") WHERE "shownAt" IS NOT NULL',
    },
    {
        type: 'index',
        name: 'automations_name',
        tbl_name: 'automations',
        sql: 'CREATE UNIQUE INDEX automations_name ON automations ("spaceId", "nameKey") WHERE "deletedAt" IS NULL',
    },
    {
        type: 'index',
        name: 'automation_runs_task',
        tbl_name: 'automation_runs',
        sql: 'CREATE INDEX automation_runs_task ON automation_runs ("taskId", position) WHERE "taskId" IS NOT NULL',
    },
    {
        type: 'index',
        name: 'automation_task_triggers_space',
        tbl_name: 'automation_task_triggers',
        sql: 'CREATE INDEX automation_task_triggers_space ON automation_task_triggers ("spaceId")',
    },
    {
        type: 'index',
        name: 'automation_chats_run',
        tbl_name: 'automation_chats',
        sql: 'CREATE INDEX automation_chats_run ON automation_chats ("runId")',
    },
    {
        type: 'index',
        name: 'automation_schedules_next',
        tbl_name: 'automation_schedules',
        sql: 'CREATE INDEX automation_schedules_next ON automation_schedules ("nextAt")',
    },
    {
        type: 'index',
        name: 'automation_runs_space',
        tbl_name: 'automation_runs',
        sql: 'CREATE UNIQUE INDEX automation_runs_space ON automation_runs ("spaceId", position)',
    },
    {
        type: 'index',
        name: 'automation_runs_automation',
        tbl_name: 'automation_runs',
        sql: 'CREATE INDEX automation_runs_automation ON automation_runs ("automationId", position)',
    },
    {
        type: 'index',
        name: 'automation_runs_open',
        tbl_name: 'automation_runs',
        sql: 'CREATE INDEX automation_runs_open ON automation_runs ("machineId") WHERE "finishedAt" IS NULL',
    },
    {
        type: 'index',
        name: 'automation_runs_finished',
        tbl_name: 'automation_runs',
        sql: 'CREATE INDEX automation_runs_finished ON automation_runs ("finishedAt")',
    },
    {
        type: 'index',
        name: 'integration_events_received',
        tbl_name: 'integration_events',
        sql: 'CREATE INDEX integration_events_received ON integration_events ("receivedAt")',
    },
    {
        type: 'index',
        name: 'integration_events_open',
        tbl_name: 'integration_events',
        sql: 'CREATE INDEX integration_events_open ON integration_events ("connectionId", "subjectId", position) WHERE "tryAt" IS NOT NULL',
    },
    {
        type: 'index',
        name: 'integration_events_body',
        tbl_name: 'integration_events',
        sql: 'CREATE UNIQUE INDEX integration_events_body ON integration_events ("connectionId", "bodyHash")',
    },
    {
        type: 'index',
        name: 'integration_events_delivery',
        tbl_name: 'integration_events',
        sql: 'CREATE UNIQUE INDEX integration_events_delivery ON integration_events ("connectionId", "deliveryId")',
    },
    {
        type: 'index',
        name: 'integration_connections_account',
        tbl_name: 'integration_connections',
        sql: 'CREATE UNIQUE INDEX integration_connections_account ON integration_connections (service, "accountKey") WHERE "accountKey" IS NOT NULL',
    },
    {
        type: 'index',
        name: 'integration_connections_name',
        tbl_name: 'integration_connections',
        sql: 'CREATE UNIQUE INDEX integration_connections_name ON integration_connections ("teamId", "nameKey")',
    },
    {
        type: 'index',
        name: 'automation_run_links_url',
        tbl_name: 'automation_run_links',
        sql: 'CREATE INDEX automation_run_links_url ON automation_run_links (url)',
    },
    {
        type: 'index',
        name: 'automation_event_triggers_connection',
        tbl_name: 'automation_event_triggers',
        sql: 'CREATE INDEX automation_event_triggers_connection ON automation_event_triggers ("connectionId", event)',
    },
    {
        type: 'index',
        name: 'automation_runs_subject',
        tbl_name: 'automation_runs',
        sql: 'CREATE INDEX automation_runs_subject ON automation_runs ("subjectKey", position) WHERE "subjectKey" IS NOT NULL',
    },
    {
        type: 'index',
        name: 'account_identities_user',
        tbl_name: 'account_identities',
        sql: 'CREATE INDEX account_identities_user ON account_identities(userId)',
    },
    {
        type: 'index',
        name: 'account_links_expiry',
        tbl_name: 'account_links',
        sql: 'CREATE INDEX account_links_expiry ON account_links(expiresAt)',
    },
    {
        type: 'index',
        name: 'browser_sessions_expiry',
        tbl_name: 'browser_sessions',
        sql: 'CREATE INDEX browser_sessions_expiry ON browser_sessions(expiresAt)',
    },
    {
        type: 'index',
        name: 'desktop_authorizations_expiry',
        tbl_name: 'desktop_authorizations',
        sql: 'CREATE INDEX desktop_authorizations_expiry ON desktop_authorizations(expiresAt)',
    },
    {
        type: 'index',
        name: 'email_links_address',
        tbl_name: 'email_links',
        sql: 'CREATE INDEX email_links_address ON email_links(email,purpose)',
    },
    {
        type: 'index',
        name: 'email_links_expiry',
        tbl_name: 'email_links',
        sql: 'CREATE INDEX email_links_expiry ON email_links(expiresAt)',
    },
    {
        type: 'index',
        name: 'idempotency_keys_expiry',
        tbl_name: 'idempotency_keys',
        sql: 'CREATE INDEX idempotency_keys_expiry ON idempotency_keys("expiresAt")',
    },
    {
        type: 'index',
        name: 'invitation_targets_email',
        tbl_name: 'invitation_targets',
        sql: 'CREATE INDEX invitation_targets_email ON invitation_targets(email)',
    },
    {
        type: 'index',
        name: 'invitation_targets_user',
        tbl_name: 'invitation_targets',
        sql: 'CREATE INDEX invitation_targets_user ON invitation_targets(userId)',
    },
    {
        type: 'index',
        name: 'invitations_expiry',
        tbl_name: 'invitations',
        sql: 'CREATE INDEX invitations_expiry ON invitations(state,expiresAt)',
    },
    {
        type: 'index',
        name: 'invitations_organization',
        tbl_name: 'invitations',
        sql: 'CREATE INDEX invitations_organization ON invitations(teamId)',
    },
    {
        type: 'index',
        name: 'login_attempts_until',
        tbl_name: 'login_attempts',
        sql: 'CREATE INDEX login_attempts_until ON login_attempts(until)',
    },
    {
        type: 'index',
        name: 'machine_chats_machine',
        tbl_name: 'machine_chats',
        sql: 'CREATE INDEX machine_chats_machine ON machine_chats(machineId, projectId)',
    },
    {
        type: 'index',
        name: 'machine_chats_space_owner',
        tbl_name: 'machine_chats',
        sql: 'CREATE INDEX machine_chats_space_owner ON machine_chats(spaceId, ownerUserId, createdAt)',
    },
    {
        type: 'index',
        name: 'machine_controllers_active',
        tbl_name: 'machine_controllers',
        sql: 'CREATE UNIQUE INDEX machine_controllers_active ON machine_controllers(machineId, credentialId) WHERE revokedAt IS NULL',
    },
    {
        type: 'index',
        name: 'machine_controllers_credential',
        tbl_name: 'machine_controllers',
        sql: 'CREATE INDEX machine_controllers_credential ON machine_controllers(credentialId) WHERE revokedAt IS NULL',
    },
    {
        type: 'index',
        name: 'machine_requests_open',
        tbl_name: 'machine_requests',
        sql: 'CREATE INDEX machine_requests_open ON machine_requests(machineId, state)',
    },
    {
        type: 'index',
        name: 'machine_workspace_grants_user',
        tbl_name: 'machine_workspace_grants',
        sql: 'CREATE INDEX machine_workspace_grants_user ON machine_workspace_grants(userId)',
    },
    {
        type: 'index',
        name: 'organization_creators_user',
        tbl_name: 'organization_creators',
        sql: 'CREATE INDEX organization_creators_user ON organization_creators(userId)',
    },
    {
        type: 'index',
        name: 'organization_mcp_servers_space',
        tbl_name: 'organization_mcp_servers',
        sql: 'CREATE INDEX organization_mcp_servers_space ON organization_mcp_servers(spaceId)',
    },
    {
        type: 'index',
        name: 'organization_mcp_servers_team',
        tbl_name: 'organization_mcp_servers',
        sql: 'CREATE INDEX organization_mcp_servers_team ON organization_mcp_servers(teamId)',
    },
    {
        type: 'index',
        name: 'organization_resource_access_resource',
        tbl_name: 'organization_resource_access',
        sql: 'CREATE INDEX organization_resource_access_resource ON organization_resource_access(resourceType, resourceId)',
    },
    {
        type: 'index',
        name: 'organization_resource_members_user',
        tbl_name: 'organization_resource_members',
        sql: 'CREATE INDEX organization_resource_members_user ON organization_resource_members(teamId, userId)',
    },
    {
        type: 'index',
        name: 'pending_signups_expiry',
        tbl_name: 'pending_signups',
        sql: 'CREATE INDEX pending_signups_expiry ON pending_signups(expiresAt)',
    },
    {
        type: 'index',
        name: 'social_flows_expiry',
        tbl_name: 'social_flows',
        sql: 'CREATE INDEX social_flows_expiry ON social_flows(expiresAt)',
    },
    {
        type: 'index',
        name: 'social_handoffs_expiry',
        tbl_name: 'social_handoffs',
        sql: 'CREATE INDEX social_handoffs_expiry ON social_handoffs(expiresAt)',
    },
    {
        type: 'index',
        name: 'space_folders_space',
        tbl_name: 'space_folders',
        sql: 'CREATE INDEX space_folders_space ON space_folders(spaceId)',
    },
    {
        type: 'index',
        name: 'spaces_team',
        tbl_name: 'spaces',
        sql: 'CREATE INDEX spaces_team ON spaces(teamId)',
    },
    {
        type: 'index',
        name: 'task_attachment_deletions_retry',
        tbl_name: 'task_attachment_deletions',
        sql: 'CREATE INDEX task_attachment_deletions_retry ON task_attachment_deletions(retryAt, id)',
    },
    {
        type: 'index',
        name: 'task_attachment_deletions_team',
        tbl_name: 'task_attachment_deletions',
        sql: 'CREATE INDEX task_attachment_deletions_team ON task_attachment_deletions(teamId)',
    },
    {
        type: 'index',
        name: 'task_attachments_task',
        tbl_name: 'task_attachments',
        sql: 'CREATE INDEX task_attachments_task ON task_attachments(taskId, detachedAt, createdAt)',
    },
    {
        type: 'index',
        name: 'task_claims_live',
        tbl_name: 'task_claims',
        sql: "CREATE UNIQUE INDEX task_claims_live ON task_claims(taskId) WHERE state IN ('pending','accepted')",
    },
    {
        type: 'index',
        name: 'task_claims_task',
        tbl_name: 'task_claims',
        sql: 'CREATE INDEX task_claims_task ON task_claims(taskId)',
    },
    {
        type: 'index',
        name: 'task_comments_task',
        tbl_name: 'task_comments',
        sql: 'CREATE INDEX task_comments_task ON task_comments(taskId)',
    },
    {
        type: 'index',
        name: 'task_events_task',
        tbl_name: 'task_events',
        sql: 'CREATE INDEX task_events_task ON task_events(taskId, createdAt)',
    },
    {
        type: 'index',
        name: 'task_local_chats_chat',
        tbl_name: 'task_local_chats',
        sql: 'CREATE INDEX task_local_chats_chat ON task_local_chats(machineId, localChatId)',
    },
    {
        type: 'index',
        name: 'task_locations_task',
        tbl_name: 'task_locations',
        sql: 'CREATE INDEX task_locations_task ON task_locations(taskId)',
    },
    {
        type: 'index',
        name: 'task_statuses_space',
        tbl_name: 'task_statuses',
        sql: 'CREATE INDEX task_statuses_space ON task_statuses(spaceId)',
    },
    {
        type: 'index',
        name: 'user_machine_preferences_machine',
        tbl_name: 'user_machine_preferences',
        sql: 'CREATE INDEX user_machine_preferences_machine ON user_machine_preferences(machineId)',
    },
    {
        type: 'index',
        name: 'user_mcp_preferences_server',
        tbl_name: 'user_mcp_preferences',
        sql: 'CREATE INDEX user_mcp_preferences_server ON user_mcp_preferences(serverId)',
    },
    {
        type: 'table',
        name: 'account_emails',
        tbl_name: 'account_emails',
        sql: 'CREATE TABLE account_emails (userId TEXT PRIMARY KEY REFERENCES users(id), email TEXT UNIQUE NOT NULL, verifiedAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'account_identities',
        tbl_name: 'account_identities',
        sql: "CREATE TABLE account_identities (provider TEXT NOT NULL CHECK(provider IN ('google','github')), subject TEXT NOT NULL, userId TEXT NOT NULL REFERENCES users(id), email TEXT, linkedAt INTEGER NOT NULL, lastUsedAt INTEGER, PRIMARY KEY(provider,subject), UNIQUE(provider,userId))",
    },
    {
        type: 'table',
        name: 'account_links',
        tbl_name: 'account_links',
        sql: 'CREATE TABLE account_links (hash TEXT PRIMARY KEY, userId TEXT UNIQUE NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'account_passwords',
        tbl_name: 'account_passwords',
        sql: 'CREATE TABLE account_passwords (userId TEXT PRIMARY KEY REFERENCES users(id), login TEXT UNIQUE NOT NULL, password TEXT NOT NULL)',
    },
    {
        type: 'table',
        name: 'audit_events',
        tbl_name: 'audit_events',
        sql: 'CREATE TABLE audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, teamId TEXT, userId TEXT, detail TEXT NOT NULL)',
    },
    {
        type: 'table',
        name: 'automation_answers',
        tbl_name: 'automation_answers',
        sql: 'CREATE TABLE automation_answers (\n        id TEXT PRIMARY KEY,\n        "runId" TEXT NOT NULL REFERENCES automation_runs(id),\n        "questionId" TEXT NOT NULL,\n        answer TEXT,\n        "answeredBy" TEXT,\n        source TEXT NOT NULL,\n        state TEXT NOT NULL,\n        "answeredAt" INTEGER NOT NULL\n    )',
    },
    {
        type: 'table',
        name: 'automation_calls',
        tbl_name: 'automation_calls',
        sql: 'CREATE TABLE automation_calls (\n        "runId" TEXT NOT NULL REFERENCES automation_runs(id),\n        "userId" TEXT NOT NULL REFERENCES users(id),\n        since INTEGER,\n        failed INTEGER NOT NULL,\n        "pushAt" INTEGER,\n        "pushedKey" TEXT,\n        "shownAt" INTEGER,\n        "dismissedKey" TEXT,\n        PRIMARY KEY("runId", "userId")\n    )',
    },
    {
        type: 'table',
        name: 'automation_device_checks',
        tbl_name: 'automation_device_checks',
        sql: 'CREATE TABLE automation_device_checks (\n        "teamId" TEXT NOT NULL REFERENCES teams(id),\n        "machineId" TEXT NOT NULL REFERENCES machines(id),\n        "spaceId" TEXT NOT NULL,\n        report TEXT NOT NULL,\n        "checkedAt" INTEGER NOT NULL,\n        PRIMARY KEY("teamId", "machineId", "spaceId")\n    )',
    },
    {
        type: 'table',
        name: 'automation_runs',
        tbl_name: 'automation_runs',
        sql: 'CREATE TABLE automation_runs (\n        id TEXT PRIMARY KEY,\n        "spaceId" TEXT NOT NULL REFERENCES spaces(id),\n        "automationId" TEXT NOT NULL REFERENCES automations(id),\n        position INTEGER NOT NULL,\n        name TEXT NOT NULL,\n        version INTEGER NOT NULL,\n        "machineId" TEXT NOT NULL REFERENCES machines(id),\n        "folderId" TEXT,\n        state TEXT NOT NULL,\n        "triggerType" TEXT NOT NULL,\n        "plannedAt" INTEGER NOT NULL,\n        "startedBy" TEXT,\n        "againOf" TEXT,\n        "stepsTotal" INTEGER NOT NULL,\n        "waitSince" INTEGER,\n        "waitReason" TEXT,\n        "waitText" TEXT,\n        "startUntil" INTEGER,\n        "nextTryAt" INTEGER,\n        "sentAt" INTEGER,\n        "takenAt" INTEGER,\n        "deviceSeq" INTEGER NOT NULL,\n        report TEXT,\n        "reportedAt" INTEGER,\n        "askedAt" INTEGER,\n        "questionId" TEXT,\n        "askedIds" TEXT,\n        "answerId" TEXT,\n        "callKey" TEXT,\n        error TEXT,\n        failure TEXT,\n        note TEXT,\n        "retryKey" TEXT,\n        "cancelRequestedAt" INTEGER,\n        "cancelledBy" TEXT,\n        "createdAt" INTEGER NOT NULL,\n        "startedAt" INTEGER,\n        "finishedAt" INTEGER,\n        revision INTEGER NOT NULL,\n        "triggerWhen" TEXT,\n        "taskId" TEXT,\n        "taskKey" TEXT,\n        "taskTitle" TEXT,\n        depth INTEGER NOT NULL DEFAULT 1,\n        "causedBy" TEXT,\n        "subjectKey" TEXT,\n        event TEXT,\n        outsider INTEGER NOT NULL DEFAULT 0,\n        checkout TEXT\n    )',
    },
    {
        type: 'table',
        name: 'automation_chats',
        tbl_name: 'automation_chats',
        sql: 'CREATE TABLE automation_chats (\n        "machineId" TEXT NOT NULL REFERENCES machines(id),\n        "chatId" TEXT NOT NULL,\n        "runId" TEXT NOT NULL REFERENCES automation_runs(id),\n        PRIMARY KEY("machineId", "chatId")\n    )',
    },
    {
        type: 'table',
        name: 'automation_task_triggers',
        tbl_name: 'automation_task_triggers',
        sql: 'CREATE TABLE automation_task_triggers (\n        "automationId" TEXT NOT NULL REFERENCES automations(id),\n        position INTEGER NOT NULL,\n        "spaceId" TEXT NOT NULL REFERENCES spaces(id),\n        conditions TEXT NOT NULL,\n        broken INTEGER NOT NULL DEFAULT 0,\n        PRIMARY KEY("automationId", position)\n    )',
    },
    {
        type: 'table',
        name: 'automation_schedules',
        tbl_name: 'automation_schedules',
        sql: 'CREATE TABLE automation_schedules (\n        "automationId" TEXT NOT NULL REFERENCES automations(id),\n        position INTEGER NOT NULL,\n        schedule TEXT NOT NULL,\n        "nextAt" INTEGER NOT NULL,\n        PRIMARY KEY("automationId", position)\n    )',
    },
    {
        type: 'table',
        name: 'automation_spaces',
        tbl_name: 'automation_spaces',
        sql: 'CREATE TABLE automation_spaces (\n        "spaceId" TEXT PRIMARY KEY REFERENCES spaces(id),\n        automations INTEGER NOT NULL,\n        runs INTEGER NOT NULL\n    )',
    },
    {
        type: 'table',
        name: 'automation_stops',
        tbl_name: 'automation_stops',
        sql: 'CREATE TABLE automation_stops (\n        "runId" TEXT PRIMARY KEY,\n        "machineId" TEXT NOT NULL REFERENCES machines(id),\n        reason TEXT NOT NULL,\n        "requestedAt" INTEGER NOT NULL\n    )',
    },
    {
        type: 'table',
        name: 'automation_versions',
        tbl_name: 'automation_versions',
        sql: 'CREATE TABLE automation_versions (\n        "automationId" TEXT NOT NULL REFERENCES automations(id),\n        version INTEGER NOT NULL,\n        document TEXT NOT NULL,\n        names TEXT NOT NULL,\n        "savedAt" INTEGER NOT NULL,\n        "savedBy" TEXT NOT NULL,\n        "verifiedAt" INTEGER,\n        "verifiedBy" TEXT,\n        "fromVersion" INTEGER,\n        PRIMARY KEY("automationId", version)\n    )',
    },
    {
        type: 'table',
        name: 'automations',
        tbl_name: 'automations',
        sql: 'CREATE TABLE automations (\n        id TEXT PRIMARY KEY,\n        "spaceId" TEXT NOT NULL REFERENCES spaces(id),\n        name TEXT NOT NULL,\n        "nameKey" TEXT NOT NULL,\n        enabled INTEGER NOT NULL,\n        version INTEGER NOT NULL,\n        "verifiedVersion" INTEGER,\n        "createdAt" INTEGER NOT NULL,\n        "updatedAt" INTEGER NOT NULL,\n        "updatedBy" TEXT NOT NULL,\n        "deletedAt" INTEGER\n    )',
    },
    {
        type: 'table',
        name: 'integration_events',
        tbl_name: 'integration_events',
        sql: 'CREATE TABLE integration_events (\n        "connectionId" TEXT NOT NULL REFERENCES integration_connections(id),\n        position INTEGER NOT NULL,\n        "deliveryId" TEXT NOT NULL,\n        "bodyHash" TEXT NOT NULL,\n        "subjectId" TEXT NOT NULL,\n        event TEXT,\n        "receivedAt" INTEGER NOT NULL,\n        "tryAt" INTEGER,\n        PRIMARY KEY("connectionId", position)\n    )',
    },
    {
        type: 'table',
        name: 'integration_connections',
        tbl_name: 'integration_connections',
        sql: 'CREATE TABLE integration_connections (\n        id TEXT PRIMARY KEY,\n        "teamId" TEXT NOT NULL REFERENCES teams(id),\n        service TEXT NOT NULL,\n        name TEXT NOT NULL,\n        "nameKey" TEXT NOT NULL,\n        account TEXT NOT NULL,\n        address TEXT NOT NULL,\n        "values" TEXT NOT NULL,\n        "createdAt" INTEGER NOT NULL,\n        "lastEventAt" INTEGER,\n        "accountKey" TEXT\n    )',
    },
    {
        type: 'table',
        name: 'automation_run_links',
        tbl_name: 'automation_run_links',
        sql: 'CREATE TABLE automation_run_links (\n        "runId" TEXT NOT NULL REFERENCES automation_runs(id),\n        url TEXT NOT NULL,\n        PRIMARY KEY("runId", url)\n    )',
    },
    {
        type: 'table',
        name: 'automation_event_triggers',
        tbl_name: 'automation_event_triggers',
        sql: 'CREATE TABLE automation_event_triggers (\n        "automationId" TEXT NOT NULL REFERENCES automations(id),\n        position INTEGER NOT NULL,\n        "spaceId" TEXT NOT NULL REFERENCES spaces(id),\n        "connectionId" TEXT NOT NULL,\n        event TEXT NOT NULL,\n        conditions TEXT NOT NULL,\n        who TEXT NOT NULL,\n        broken INTEGER NOT NULL DEFAULT 0,\n        PRIMARY KEY("automationId", position)\n    )',
    },
    {
        type: 'table',
        name: 'browser_sessions',
        tbl_name: 'browser_sessions',
        sql: 'CREATE TABLE browser_sessions (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, proof TEXT NOT NULL, csrf TEXT NOT NULL, userId TEXT NOT NULL REFERENCES users(id), origin TEXT NOT NULL, expiresAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'controller_epochs',
        tbl_name: 'controller_epochs',
        sql: 'CREATE TABLE controller_epochs (\n        machineId TEXT NOT NULL,\n        credentialId TEXT NOT NULL,\n        epoch INTEGER NOT NULL,\n        PRIMARY KEY(machineId, credentialId)\n    )',
    },
    {
        type: 'table',
        name: 'controller_pairings',
        tbl_name: 'controller_pairings',
        sql: 'CREATE TABLE controller_pairings (\n        hash TEXT PRIMARY KEY,\n        machineId TEXT NOT NULL REFERENCES machines(id),\n        expiresAt INTEGER NOT NULL\n    )',
    },
    {
        type: 'table',
        name: 'credential_lifecycle',
        tbl_name: 'credential_lifecycle',
        sql: 'CREATE TABLE credential_lifecycle (hash TEXT PRIMARY KEY REFERENCES credentials(hash) ON DELETE CASCADE, id TEXT UNIQUE NOT NULL, userId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER)',
    },
    {
        type: 'table',
        name: 'credentials',
        tbl_name: 'credentials',
        sql: 'CREATE TABLE credentials (hash TEXT PRIMARY KEY, principal TEXT NOT NULL)',
    },
    {
        type: 'table',
        name: 'desktop_authorizations',
        tbl_name: 'desktop_authorizations',
        sql: 'CREATE TABLE desktop_authorizations (id TEXT PRIMARY KEY, hash TEXT NOT NULL, state TEXT NOT NULL, expiresAt INTEGER NOT NULL, userId TEXT REFERENCES users(id), code TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, grantHash TEXT, grantUserId TEXT REFERENCES users(id), "deviceName" TEXT, "platform" TEXT)',
    },
    {
        type: 'table',
        name: 'email_links',
        tbl_name: 'email_links',
        sql: "CREATE TABLE email_links (hash TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK(purpose IN ('register','email','reset','notice')), email TEXT NOT NULL, userId TEXT REFERENCES users(id), createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL)",
    },
    {
        type: 'table',
        name: 'github_authorizations',
        tbl_name: 'github_authorizations',
        sql: 'CREATE TABLE github_authorizations (hash TEXT PRIMARY KEY, value TEXT NOT NULL)',
    },
    {
        type: 'table',
        name: 'github_grants',
        tbl_name: 'github_grants',
        sql: 'CREATE TABLE github_grants (\n            spaceId TEXT NOT NULL REFERENCES spaces(id), repository TEXT NOT NULL,\n            value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(spaceId,repository))',
    },
    {
        type: 'table',
        name: 'github_installations',
        tbl_name: 'github_installations',
        sql: 'CREATE TABLE github_installations (\n            installationId INTEGER PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id))',
    },
    {
        type: 'table',
        name: 'idempotency_keys',
        tbl_name: 'idempotency_keys',
        sql: 'CREATE TABLE idempotency_keys (\n    scope TEXT NOT NULL,\n    "principalKey" TEXT NOT NULL,\n    key TEXT NOT NULL,\n    route TEXT NOT NULL,\n    "requestHash" TEXT NOT NULL,\n    response TEXT NOT NULL,\n    "createdAt" INTEGER NOT NULL,\n    "expiresAt" INTEGER NOT NULL,\n    PRIMARY KEY(scope, "principalKey", key)\n)',
    },
    {
        type: 'table',
        name: 'identity',
        tbl_name: 'identity',
        sql: 'CREATE TABLE identity (id TEXT PRIMARY KEY)',
    },
    {
        type: 'table',
        name: 'invitation_targets',
        tbl_name: 'invitation_targets',
        sql: 'CREATE TABLE invitation_targets (invitationId TEXT PRIMARY KEY REFERENCES invitations(id), email TEXT NOT NULL, userId TEXT REFERENCES users(id))',
    },
    {
        type: 'table',
        name: 'invitations',
        tbl_name: 'invitations',
        sql: "CREATE TABLE invitations (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, teamId TEXT NOT NULL REFERENCES teams(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), spaceAccess TEXT NOT NULL CHECK(spaceAccess IN ('all','selected')), spaceIds TEXT NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','revoked','expired')), acceptedUserId TEXT REFERENCES users(id), issuer TEXT)",
    },
    {
        type: 'table',
        name: 'login_attempts',
        tbl_name: 'login_attempts',
        sql: 'CREATE TABLE login_attempts (key TEXT PRIMARY KEY, count INTEGER NOT NULL, until INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'machine_chat_tasks',
        tbl_name: 'machine_chat_tasks',
        sql: 'CREATE TABLE machine_chat_tasks (\n        chatId TEXT NOT NULL REFERENCES machine_chats(id) ON DELETE CASCADE,\n        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,\n        PRIMARY KEY(chatId, taskId)\n    )',
    },
    {
        type: 'table',
        name: 'machine_chats',
        tbl_name: 'machine_chats',
        sql: "CREATE TABLE machine_chats (\n        id TEXT PRIMARY KEY,\n        spaceId TEXT NOT NULL REFERENCES spaces(id),\n        machineId TEXT NOT NULL REFERENCES machines(id),\n        projectId TEXT NOT NULL DEFAULT '',\n        ownerUserId TEXT NOT NULL REFERENCES users(id),\n        runStatus TEXT,\n        createdAt INTEGER NOT NULL,\n        updatedAt INTEGER NOT NULL\n    )",
    },
    {
        type: 'table',
        name: 'machine_controllers',
        tbl_name: 'machine_controllers',
        sql: "CREATE TABLE machine_controllers (\n        id TEXT PRIMARY KEY,\n        machineId TEXT NOT NULL REFERENCES machines(id),\n        credentialId TEXT NOT NULL REFERENCES credential_lifecycle(id) ON DELETE CASCADE,\n        userId TEXT NOT NULL REFERENCES users(id),\n        name TEXT NOT NULL,\n        platform TEXT NOT NULL CHECK(platform IN ('linux','darwin','windows')),\n        createdAt INTEGER NOT NULL,\n        lastSeenAt INTEGER,\n        revokedAt INTEGER\n    )",
    },
    {
        type: 'table',
        name: 'machine_grants',
        tbl_name: 'machine_grants',
        sql: 'CREATE TABLE machine_grants (machineId TEXT NOT NULL REFERENCES machines(id), spaceId TEXT NOT NULL REFERENCES spaces(id), PRIMARY KEY(machineId, spaceId))',
    },
    {
        type: 'table',
        name: 'machine_requests',
        tbl_name: 'machine_requests',
        sql: "CREATE TABLE machine_requests (\n        id TEXT NOT NULL, machineId TEXT NOT NULL REFERENCES machines(id), requesterUserId TEXT NOT NULL REFERENCES users(id),\n        op TEXT NOT NULL, payload TEXT NOT NULL, spaceId TEXT REFERENCES spaces(id), chatId TEXT, runId TEXT,\n        state TEXT NOT NULL CHECK(state IN ('pending','delivered','accepted','completed','failed','expired')),\n        result TEXT, error TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,\n        seq INTEGER PRIMARY KEY AUTOINCREMENT, UNIQUE(machineId, requesterUserId, id))",
    },
    {
        type: 'table',
        name: 'machine_users',
        tbl_name: 'machine_users',
        sql: 'CREATE TABLE machine_users (machineId TEXT NOT NULL REFERENCES machines(id), userId TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(machineId, userId))',
    },
    {
        type: 'table',
        name: 'machine_workspace_grants',
        tbl_name: 'machine_workspace_grants',
        sql: 'CREATE TABLE machine_workspace_grants (\n        machineId TEXT NOT NULL REFERENCES machines(id), userId TEXT NOT NULL REFERENCES users(id),\n        teamId TEXT NOT NULL REFERENCES teams(id), grantedByUserId TEXT NOT NULL REFERENCES users(id),\n        grantedAt INTEGER NOT NULL, confirmation TEXT NOT NULL, PRIMARY KEY(machineId, userId))',
    },
    {
        type: 'table',
        name: 'machines',
        tbl_name: 'machines',
        sql: "CREATE TABLE machines (\n        id TEXT PRIMARY KEY, machineKey TEXT NOT NULL UNIQUE, name TEXT NOT NULL, ownerUserId TEXT NOT NULL REFERENCES users(id),\n        platform TEXT NOT NULL CHECK(platform IN ('linux','darwin','windows')), arch TEXT NOT NULL,\n        teamId TEXT REFERENCES teams(id), restricted INTEGER NOT NULL DEFAULT 0, capabilities TEXT, lastSeenAt INTEGER,\n        createdAt INTEGER NOT NULL, revokedAt INTEGER, controllerRequired INTEGER NOT NULL DEFAULT 0)",
    },
    {
        type: 'table',
        name: 'membership_spaces',
        tbl_name: 'membership_spaces',
        sql: 'CREATE TABLE membership_spaces (teamId TEXT NOT NULL, userId TEXT NOT NULL, spaceId TEXT NOT NULL REFERENCES spaces(id), PRIMARY KEY(teamId,userId,spaceId), FOREIGN KEY(teamId,userId) REFERENCES memberships(teamId,userId) ON DELETE CASCADE)',
    },
    {
        type: 'table',
        name: 'memberships',
        tbl_name: 'memberships',
        sql: "CREATE TABLE memberships (teamId TEXT REFERENCES teams(id), userId TEXT REFERENCES users(id), role TEXT NOT NULL CHECK(role IN ('admin','member')), spaceAccess TEXT NOT NULL DEFAULT 'all' CHECK(spaceAccess IN ('all','selected')), PRIMARY KEY(teamId,userId))",
    },
    {
        type: 'table',
        name: 'memory_notes',
        tbl_name: 'memory_notes',
        sql: "CREATE TABLE memory_notes (id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('personal','space')), subjectId TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('user','feedback','project','reference')), body TEXT NOT NULL, revision INTEGER NOT NULL, author TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, UNIQUE(scope, subjectId, name))",
    },
    {
        type: 'table',
        name: 'organization_creators',
        tbl_name: 'organization_creators',
        sql: 'CREATE TABLE organization_creators (teamId TEXT PRIMARY KEY REFERENCES teams(id), userId TEXT NOT NULL REFERENCES users(id), createdAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'organization_icons',
        tbl_name: 'organization_icons',
        sql: 'CREATE TABLE organization_icons (teamId TEXT PRIMARY KEY REFERENCES teams(id), icon TEXT NOT NULL, updatedAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'organization_mcp_servers',
        tbl_name: 'organization_mcp_servers',
        sql: "CREATE TABLE organization_mcp_servers (\n        id TEXT PRIMARY KEY,\n        teamId TEXT NOT NULL REFERENCES teams(id),\n        spaceId TEXT REFERENCES spaces(id),\n        scopeKey TEXT NOT NULL,\n        name TEXT NOT NULL,\n        nameLower TEXT NOT NULL,\n        transport TEXT NOT NULL CHECK(transport IN ('stdio','http')),\n        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),\n        command TEXT,\n        args TEXT,\n        envEncrypted TEXT,\n        envKeys TEXT,\n        url TEXT,\n        headersEncrypted TEXT,\n        headerNames TEXT,\n        hasBearerToken INTEGER NOT NULL DEFAULT 0 CHECK(hasBearerToken IN (0, 1)),\n        createdByUserId TEXT NOT NULL REFERENCES users(id),\n        createdAt INTEGER NOT NULL,\n        updatedAt INTEGER NOT NULL,\n        CHECK((spaceId IS NULL AND scopeKey = '') OR (spaceId IS NOT NULL AND scopeKey = spaceId)),\n        UNIQUE(teamId, scopeKey, nameLower)\n    )",
    },
    {
        type: 'table',
        name: 'organization_resource_access',
        tbl_name: 'organization_resource_access',
        sql: "CREATE TABLE organization_resource_access (\n        teamId TEXT NOT NULL REFERENCES teams(id),\n        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),\n        resourceId TEXT NOT NULL,\n        mode TEXT NOT NULL CHECK(mode IN ('automations','all','members','selected')),\n        updatedAt INTEGER NOT NULL,\n        PRIMARY KEY(teamId, resourceType, resourceId)\n    )",
    },
    {
        type: 'table',
        name: 'organization_resource_epochs',
        tbl_name: 'organization_resource_epochs',
        sql: "CREATE TABLE organization_resource_epochs (\n        teamId TEXT NOT NULL,\n        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),\n        resourceId TEXT NOT NULL,\n        epoch INTEGER NOT NULL,\n        PRIMARY KEY(teamId, resourceType, resourceId)\n    )",
    },
    {
        type: 'table',
        name: 'organization_resource_members',
        tbl_name: 'organization_resource_members',
        sql: "CREATE TABLE organization_resource_members (\n        teamId TEXT NOT NULL,\n        resourceType TEXT NOT NULL CHECK(resourceType IN ('machine','mcp')),\n        resourceId TEXT NOT NULL,\n        userId TEXT NOT NULL REFERENCES users(id),\n        PRIMARY KEY(teamId, resourceType, resourceId, userId),\n        FOREIGN KEY(teamId, resourceType, resourceId) REFERENCES organization_resource_access(teamId, resourceType, resourceId) ON DELETE CASCADE\n    )",
    },
    {
        type: 'table',
        name: 'organization_routes',
        tbl_name: 'organization_routes',
        sql: "CREATE TABLE organization_routes (\n        teamId TEXT PRIMARY KEY REFERENCES teams(id),\n        shortId TEXT NOT NULL UNIQUE CHECK(length(shortId)=6 AND shortId NOT GLOB '*[^a-z0-9]*')\n    )",
    },
    {
        type: 'table',
        name: 'organization_service_users',
        tbl_name: 'organization_service_users',
        sql: "CREATE TABLE organization_service_users (\n        teamId TEXT NOT NULL REFERENCES teams(id),\n        serviceKind TEXT NOT NULL CHECK(serviceKind IN ('automations')),\n        userId TEXT NOT NULL UNIQUE REFERENCES users(id),\n        PRIMARY KEY(teamId, serviceKind)\n    )",
    },
    {
        type: 'table',
        name: 'pairings',
        tbl_name: 'pairings',
        sql: 'CREATE TABLE pairings (hash TEXT PRIMARY KEY, ownerUserId TEXT NOT NULL REFERENCES users(id), expiresAt INTEGER NOT NULL, "linkCredentialId" TEXT)',
    },
    {
        type: 'table',
        name: 'pending_signups',
        tbl_name: 'pending_signups',
        sql: "CREATE TABLE pending_signups (binder TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL, code TEXT NOT NULL, expiresAt INTEGER NOT NULL, sentAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sends INTEGER NOT NULL DEFAULT 1, preferred_locale TEXT CHECK(preferred_locale IN ('en','es','ru')))",
    },
    {
        type: 'table',
        name: 'personal_organizations',
        tbl_name: 'personal_organizations',
        sql: 'CREATE TABLE personal_organizations (userId TEXT PRIMARY KEY REFERENCES users(id), teamId TEXT UNIQUE NOT NULL REFERENCES teams(id))',
    },
    {
        type: 'table',
        name: 'personal_spaces',
        tbl_name: 'personal_spaces',
        sql: 'CREATE TABLE personal_spaces (userId TEXT PRIMARY KEY REFERENCES users(id), spaceId TEXT UNIQUE NOT NULL REFERENCES spaces(id))',
    },
    {
        type: 'table',
        name: 'scoped_settings',
        tbl_name: 'scoped_settings',
        sql: 'CREATE TABLE scoped_settings (scope TEXT NOT NULL, subjectId TEXT NOT NULL, value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(scope, subjectId))',
    },
    {
        type: 'table',
        name: 'social_flows',
        tbl_name: 'social_flows',
        sql: "CREATE TABLE social_flows (hash TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK(provider IN ('google','github')), intent TEXT NOT NULL CHECK(intent IN ('sign-in','register','link')), binder TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT, userId TEXT REFERENCES users(id), sessionId TEXT, desktopId TEXT, desktopState TEXT, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL)",
    },
    {
        type: 'table',
        name: 'social_handoffs',
        tbl_name: 'social_handoffs',
        sql: 'CREATE TABLE social_handoffs (hash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES users(id), binder TEXT NOT NULL, expiresAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'space_folder_addresses',
        tbl_name: 'space_folder_addresses',
        sql: 'CREATE TABLE space_folder_addresses (folderId TEXT NOT NULL REFERENCES space_folders(id) ON DELETE CASCADE, gitUrl TEXT NOT NULL, replacedAt INTEGER NOT NULL, PRIMARY KEY(folderId, gitUrl))',
    },
    {
        type: 'table',
        name: 'space_folders',
        tbl_name: 'space_folders',
        sql: 'CREATE TABLE space_folders (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL, gitUrl TEXT, createdAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'space_icons',
        tbl_name: 'space_icons',
        sql: 'CREATE TABLE space_icons (spaceId TEXT PRIMARY KEY REFERENCES spaces(id), icon TEXT NOT NULL, updatedAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'spaces',
        tbl_name: 'spaces',
        sql: 'CREATE TABLE spaces (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id), name TEXT NOT NULL, archivedAt INTEGER)',
    },
    {
        type: 'table',
        name: 'task_archive',
        tbl_name: 'task_archive',
        sql: 'CREATE TABLE task_archive (taskId TEXT PRIMARY KEY REFERENCES tasks(id), archivedAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'task_attachment_deletions',
        tbl_name: 'task_attachment_deletions',
        sql: 'CREATE TABLE task_attachment_deletions (\n        id TEXT PRIMARY KEY,\n        teamId TEXT NOT NULL,\n        size INTEGER NOT NULL,\n        retryAt INTEGER NOT NULL\n    )',
    },
    {
        type: 'table',
        name: 'task_attachments',
        tbl_name: 'task_attachments',
        sql: 'CREATE TABLE task_attachments (\n        id TEXT PRIMARY KEY,\n        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,\n        name TEXT NOT NULL,\n        mediaType TEXT NOT NULL,\n        size INTEGER NOT NULL,\n        createdAt INTEGER NOT NULL,\n        createdBy TEXT NOT NULL,\n        detachedAt INTEGER\n    )',
    },
    {
        type: 'table',
        name: 'task_claims',
        tbl_name: 'task_claims',
        sql: "CREATE TABLE task_claims (\n        id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), machineId TEXT NOT NULL REFERENCES machines(id), chatId TEXT NOT NULL, runId TEXT,\n        actor TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','accepted','failed','released')), reason TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)",
    },
    {
        type: 'table',
        name: 'task_comment_edits',
        tbl_name: 'task_comment_edits',
        sql: 'CREATE TABLE task_comment_edits (commentId TEXT PRIMARY KEY REFERENCES task_comments(id), editedAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'task_comments',
        tbl_name: 'task_comments',
        sql: 'CREATE TABLE task_comments (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), author TEXT NOT NULL, body TEXT NOT NULL, createdAt INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'task_deps',
        tbl_name: 'task_deps',
        sql: 'CREATE TABLE task_deps (taskId TEXT NOT NULL REFERENCES tasks(id), dependsOnId TEXT NOT NULL REFERENCES tasks(id), PRIMARY KEY(taskId, dependsOnId))',
    },
    {
        type: 'table',
        name: 'task_events',
        tbl_name: 'task_events',
        sql: "CREATE TABLE task_events (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), actor TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('created','edited','archived','restored')), field TEXT, fromValue TEXT, toValue TEXT, createdAt INTEGER NOT NULL)",
    },
    {
        type: 'table',
        name: 'task_label_links',
        tbl_name: 'task_label_links',
        sql: 'CREATE TABLE task_label_links (taskId TEXT NOT NULL REFERENCES tasks(id), labelId TEXT NOT NULL REFERENCES task_labels(id), position INTEGER NOT NULL, PRIMARY KEY(taskId, labelId))',
    },
    {
        type: 'table',
        name: 'task_labels',
        tbl_name: 'task_labels',
        sql: 'CREATE TABLE task_labels (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL COLLATE NOCASE, color TEXT NOT NULL, UNIQUE(spaceId, name))',
    },
    {
        type: 'table',
        name: 'task_local_chats',
        tbl_name: 'task_local_chats',
        sql: 'CREATE TABLE task_local_chats (\n        taskId TEXT NOT NULL REFERENCES tasks(id), spaceId TEXT NOT NULL REFERENCES spaces(id), machineId TEXT NOT NULL REFERENCES machines(id),\n        ownerUserId TEXT NOT NULL REFERENCES users(id), localChatId TEXT NOT NULL, runStatus TEXT, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,\n        PRIMARY KEY(taskId, machineId, localChatId))',
    },
    {
        type: 'table',
        name: 'task_locations',
        tbl_name: 'task_locations',
        sql: 'CREATE TABLE task_locations (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), machineId TEXT NOT NULL REFERENCES machines(id), chatId TEXT NOT NULL, runId TEXT, path TEXT NOT NULL, prUrl TEXT)',
    },
    {
        type: 'table',
        name: 'task_references',
        tbl_name: 'task_references',
        sql: "CREATE TABLE task_references (taskId TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL, folderId TEXT, path TEXT, kind TEXT NOT NULL DEFAULT 'file' CHECK(kind IN ('file','url')), url TEXT, title TEXT, PRIMARY KEY(taskId, position), CHECK((kind='file' AND folderId IS NOT NULL AND path IS NOT NULL AND url IS NULL AND title IS NULL) OR (kind='url' AND folderId IS NULL AND path IS NULL AND url IS NOT NULL)))",
    },
    {
        type: 'table',
        name: 'task_spaces',
        tbl_name: 'task_spaces',
        sql: 'CREATE TABLE task_spaces (spaceId TEXT PRIMARY KEY REFERENCES spaces(id), prefix TEXT NOT NULL, nextNumber INTEGER NOT NULL, revision INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'task_statuses',
        tbl_name: 'task_statuses',
        sql: "CREATE TABLE task_statuses (id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), name TEXT NOT NULL, category TEXT NOT NULL CHECK(category IN ('backlog','todo','active','review','done','canceled')), position INTEGER NOT NULL)",
    },
    {
        type: 'table',
        name: 'task_assignees',
        tbl_name: 'task_assignees',
        sql: "CREATE TABLE task_assignees (taskId TEXT NOT NULL REFERENCES tasks(id), position INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('user','role')), assigneeId TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(taskId, kind, assigneeId))",
    },
    {
        type: 'index',
        name: 'task_assignees_assignee',
        tbl_name: 'task_assignees',
        sql: 'CREATE INDEX task_assignees_assignee ON task_assignees(kind, assigneeId)',
    },
    {
        type: 'table',
        name: 'tasks',
        tbl_name: 'tasks',
        sql: "CREATE TABLE tasks (\n        id TEXT PRIMARY KEY, spaceId TEXT NOT NULL REFERENCES spaces(id), number INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,\n        statusId TEXT NOT NULL REFERENCES task_statuses(id), parentId TEXT REFERENCES tasks(id), assigneeUserId TEXT REFERENCES users(id),\n        createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, closedAt INTEGER, revision INTEGER NOT NULL, priority TEXT CHECK(priority IN ('urgent','high','medium','low')), estimate TEXT CHECK(estimate IN ('xs','s','m','l','xl')),\n        UNIQUE(spaceId, number))",
    },
    {
        type: 'table',
        name: 'teams',
        tbl_name: 'teams',
        sql: 'CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL)',
    },
    {
        type: 'table',
        name: 'push_registrations',
        tbl_name: 'push_registrations',
        sql: "CREATE TABLE push_registrations (\n        credentialId TEXT PRIMARY KEY REFERENCES credential_lifecycle(id) ON DELETE CASCADE,\n        platform TEXT NOT NULL CHECK(platform IN ('android','ios')),\n        appId TEXT NOT NULL,\n        token TEXT NOT NULL UNIQUE,\n        locale TEXT NOT NULL,\n        scope TEXT NOT NULL,\n        replies INTEGER NOT NULL,\n        completionSound INTEGER NOT NULL,\n        attentionSound INTEGER NOT NULL,\n        updatedAt INTEGER NOT NULL\n    , drawsStatus INTEGER NOT NULL DEFAULT 0 CHECK(drawsStatus IN (0,1)))",
    },
    {
        type: 'table',
        name: 'usage_sources',
        tbl_name: 'usage_sources',
        sql: 'CREATE TABLE usage_sources (\n        userId TEXT NOT NULL REFERENCES users(id),\n        sourceId TEXT NOT NULL,\n        machineId TEXT NOT NULL,\n        startedAt INTEGER NOT NULL,\n        PRIMARY KEY(userId, sourceId)\n    )',
    },
    {
        type: 'table',
        name: 'usage_periods',
        tbl_name: 'usage_periods',
        sql: 'CREATE TABLE usage_periods (\n        userId TEXT NOT NULL REFERENCES users(id),\n        sourceId TEXT NOT NULL,\n        period TEXT NOT NULL,\n        digest TEXT NOT NULL,\n        value TEXT NOT NULL,\n        PRIMARY KEY(userId, sourceId, period)\n    )',
    },
    {
        type: 'table',
        name: 'user_machine_preferences',
        tbl_name: 'user_machine_preferences',
        sql: 'CREATE TABLE user_machine_preferences (\n        userId TEXT NOT NULL REFERENCES users(id),\n        machineId TEXT NOT NULL REFERENCES machines(id),\n        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),\n        updatedAt INTEGER NOT NULL,\n        PRIMARY KEY(userId, machineId)\n    )',
    },
    {
        type: 'table',
        name: 'user_mcp_preferences',
        tbl_name: 'user_mcp_preferences',
        sql: 'CREATE TABLE user_mcp_preferences (\n        userId TEXT NOT NULL REFERENCES users(id),\n        serverId TEXT NOT NULL REFERENCES organization_mcp_servers(id) ON DELETE CASCADE,\n        enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),\n        updatedAt INTEGER NOT NULL,\n        PRIMARY KEY(userId, serverId)\n    )',
    },
    {
        type: 'table',
        name: 'user_profiles',
        tbl_name: 'user_profiles',
        sql: 'CREATE TABLE user_profiles (userId TEXT PRIMARY KEY REFERENCES users(id), avatar TEXT NOT NULL)',
    },
    {
        type: 'table',
        name: 'users',
        tbl_name: 'users',
        sql: "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, disabledAt INTEGER, preferred_locale TEXT CHECK(preferred_locale IN ('en','es','ru')))",
    },
    {
        type: 'table',
        name: 'workspace_grant_epochs',
        tbl_name: 'workspace_grant_epochs',
        sql: 'CREATE TABLE workspace_grant_epochs (machineId TEXT NOT NULL, userId TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(machineId,userId))',
    },
    {
        type: 'table',
        name: 'workspace_user_epochs',
        tbl_name: 'workspace_user_epochs',
        sql: 'CREATE TABLE workspace_user_epochs (userId TEXT PRIMARY KEY, epoch INTEGER NOT NULL)',
    },
    {
        type: 'trigger',
        name: 'machine_controller_deleted',
        tbl_name: 'machine_controllers',
        sql: 'CREATE TRIGGER machine_controller_deleted AFTER DELETE ON machine_controllers\n    WHEN OLD.revokedAt IS NULL BEGIN\n        INSERT INTO controller_epochs VALUES (OLD.machineId, OLD.credentialId, 1)\n        ON CONFLICT(machineId, credentialId) DO UPDATE SET epoch=epoch+1;\n    END',
    },
    {
        type: 'trigger',
        name: 'machine_controller_revoked',
        tbl_name: 'machine_controllers',
        sql: 'CREATE TRIGGER machine_controller_revoked AFTER UPDATE OF revokedAt ON machine_controllers\n    WHEN OLD.revokedAt IS NULL AND NEW.revokedAt IS NOT NULL BEGIN\n        INSERT INTO controller_epochs VALUES (NEW.machineId, NEW.credentialId, 1)\n        ON CONFLICT(machineId, credentialId) DO UPDATE SET epoch=epoch+1;\n    END',
    },
    {
        type: 'trigger',
        name: 'workspace_grant_deleted',
        tbl_name: 'machine_workspace_grants',
        sql: 'CREATE TRIGGER workspace_grant_deleted AFTER DELETE ON machine_workspace_grants BEGIN\n        INSERT INTO workspace_grant_epochs VALUES (OLD.machineId, OLD.userId, 1)\n        ON CONFLICT(machineId,userId) DO UPDATE SET epoch=epoch+1;\n    END',
    },
    {
        type: 'trigger',
        name: 'workspace_user_disabled',
        tbl_name: 'users',
        sql: 'CREATE TRIGGER workspace_user_disabled AFTER UPDATE OF disabledAt ON users\n    WHEN OLD.disabledAt IS NULL AND NEW.disabledAt IS NOT NULL BEGIN\n        INSERT INTO workspace_user_epochs VALUES (NEW.id, 1)\n        ON CONFLICT(userId) DO UPDATE SET epoch=epoch+1;\n    END',
    },
    {
        type: 'table',
        name: 'push_deliveries',
        tbl_name: 'push_deliveries',
        sql: 'CREATE TABLE push_deliveries (\n        credentialId TEXT NOT NULL REFERENCES push_registrations(credentialId) ON DELETE CASCADE,\n        machineId TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,\n        chatId TEXT NOT NULL,\n        revision INTEGER NOT NULL,\n        active INTEGER NOT NULL CHECK(active IN (0,1)),\n        updatedAt INTEGER NOT NULL,\n        PRIMARY KEY(credentialId,machineId,chatId)\n    )',
    },
    {
        type: 'index',
        name: 'push_deliveries_machine',
        tbl_name: 'push_deliveries',
        sql: 'CREATE INDEX push_deliveries_machine ON push_deliveries(machineId)',
    },
    {
        type: 'table',
        name: 'push_sync_state',
        tbl_name: 'push_sync_state',
        sql: 'CREATE TABLE push_sync_state (\n        machineId TEXT PRIMARY KEY REFERENCES machines(id) ON DELETE CASCADE,\n        revision INTEGER NOT NULL\n    )',
    },
    {
        type: 'table',
        name: 'web_push_keys',
        tbl_name: 'web_push_keys',
        sql: 'CREATE TABLE web_push_keys (id INTEGER PRIMARY KEY CHECK(id=1), "publicKey" TEXT NOT NULL, "privateKey" TEXT NOT NULL, subject TEXT NOT NULL, "createdAt" INTEGER NOT NULL)',
    },
    {
        type: 'table',
        name: 'web_push_registrations',
        tbl_name: 'web_push_registrations',
        sql: 'CREATE TABLE web_push_registrations ("sessionId" TEXT PRIMARY KEY REFERENCES browser_sessions(id) ON DELETE CASCADE, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, locale TEXT NOT NULL, scope TEXT NOT NULL, replies INTEGER NOT NULL, "completionSound" INTEGER NOT NULL, "attentionSound" INTEGER NOT NULL, "updatedAt" INTEGER NOT NULL)',
    },
];

export const TABLES: {
    name: string;
    columns: { name: string; type: string; pk: number }[];
    sequenceColumn?: string;
}[] = [
    {
        name: 'account_emails',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'email',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'verifiedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'account_identities',
        columns: [
            {
                name: 'provider',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'subject',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'email',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'linkedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'lastUsedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'account_links',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'account_passwords',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'login',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'password',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'audit_events',
        columns: [
            {
                name: 'seq',
                type: 'INTEGER',
                pk: 1,
            },
            {
                name: 'at',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'actor',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'action',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'detail',
                type: 'TEXT',
                pk: 0,
            },
        ],
        sequenceColumn: 'seq',
    },
    {
        name: 'automation_answers',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'runId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'questionId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'answer',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'answeredBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'source',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'state',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'answeredAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_calls',
        columns: [
            {
                name: 'runId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'since',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'failed',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'pushAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'pushedKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'shownAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'dismissedKey',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_device_checks',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'report',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'checkedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_runs',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'automationId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'version',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'folderId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'state',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'triggerType',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'plannedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'startedBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'againOf',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'stepsTotal',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'waitSince',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'waitReason',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'waitText',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'startUntil',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'nextTryAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'sentAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'takenAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'deviceSeq',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'report',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'reportedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'askedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'questionId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'askedIds',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'answerId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'callKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'error',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'failure',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'note',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'retryKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'cancelRequestedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'cancelledBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'startedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'finishedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'triggerWhen',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'taskKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'taskTitle',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'depth',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'causedBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'subjectKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'event',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'outsider',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'checkout',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_chats',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'chatId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'runId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_task_triggers',
        columns: [
            {
                name: 'automationId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 2,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'conditions',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'broken',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_schedules',
        columns: [
            {
                name: 'automationId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 2,
            },
            {
                name: 'schedule',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'nextAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_spaces',
        columns: [
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'automations',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'runs',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_stops',
        columns: [
            {
                name: 'runId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'reason',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'requestedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_versions',
        columns: [
            {
                name: 'automationId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'version',
                type: 'INTEGER',
                pk: 2,
            },
            {
                name: 'document',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'names',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'savedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'savedBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'verifiedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'verifiedBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'fromVersion',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'automations',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'nameKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'enabled',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'version',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'verifiedVersion',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'deletedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'integration_events',
        columns: [
            {
                name: 'connectionId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 2,
            },
            {
                name: 'deliveryId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'bodyHash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'subjectId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'event',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'receivedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'tryAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'integration_connections',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'service',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'nameKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'account',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'address',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'values',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'lastEventAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'accountKey',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'automation_run_links',
        columns: [
            {
                name: 'runId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'url',
                type: 'TEXT',
                pk: 2,
            },
        ],
    },
    {
        name: 'automation_event_triggers',
        columns: [
            {
                name: 'automationId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 2,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'connectionId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'event',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'conditions',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'who',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'broken',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'browser_sessions',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'hash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'proof',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'csrf',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'origin',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'controller_epochs',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'credentialId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'epoch',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'controller_pairings',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'credential_lifecycle',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'id',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'credentials',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'principal',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'desktop_authorizations',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'hash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'state',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'code',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'attempts',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'grantHash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'grantUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'deviceName',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'platform',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'email_links',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'purpose',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'email',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'github_authorizations',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'value',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'github_grants',
        columns: [
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'repository',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'value',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'github_installations',
        columns: [
            {
                name: 'installationId',
                type: 'INTEGER',
                pk: 1,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'identity',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
        ],
    },
    {
        name: 'invitation_targets',
        columns: [
            {
                name: 'invitationId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'email',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'invitations',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'hash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'role',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'spaceAccess',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'spaceIds',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'state',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'acceptedUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'issuer',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'login_attempts',
        columns: [
            {
                name: 'key',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'count',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'until',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'machine_chat_tasks',
        columns: [
            {
                name: 'chatId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 2,
            },
        ],
    },
    {
        name: 'machine_chats',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'projectId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'ownerUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'runStatus',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'machine_controllers',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'credentialId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'platform',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'lastSeenAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'revokedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'machine_grants',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 2,
            },
        ],
    },
    {
        name: 'machine_requests',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'requesterUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'op',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'payload',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'chatId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'runId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'state',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'result',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'error',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'seq',
                type: 'INTEGER',
                pk: 1,
            },
        ],
        sequenceColumn: 'seq',
    },
    {
        name: 'machine_users',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 2,
            },
        ],
    },
    {
        name: 'machine_workspace_grants',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'grantedByUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'grantedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'confirmation',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'machines',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'ownerUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'platform',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'arch',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'restricted',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'capabilities',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'lastSeenAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'revokedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'controllerRequired',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'membership_spaces',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 3,
            },
        ],
    },
    {
        name: 'memberships',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'role',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'spaceAccess',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'memory_notes',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'scope',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'subjectId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'description',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'type',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'body',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'author',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_creators',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_icons',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'icon',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_resource_access',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'resourceType',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'resourceId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'mode',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_resource_epochs',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'resourceType',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'resourceId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'epoch',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_resource_members',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'resourceType',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'resourceId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 4,
            },
        ],
    },
    {
        name: 'organization_routes',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'shortId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_service_users',
        columns: [
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'serviceKind',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'pairings',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'ownerUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'linkCredentialId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'pending_signups',
        columns: [
            {
                name: 'binder',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'email',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'password',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'code',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'sentAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'attempts',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'sends',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'preferred_locale',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'personal_organizations',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'personal_spaces',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'scoped_settings',
        columns: [
            {
                name: 'scope',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'subjectId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'value',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'social_flows',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'provider',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'intent',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'binder',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'verifier',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'nonce',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'sessionId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'desktopId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'desktopState',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'social_handoffs',
        columns: [
            {
                name: 'hash',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'binder',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'space_folders',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'gitUrl',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'space_folder_addresses',
        columns: [
            {
                name: 'folderId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'gitUrl',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'replacedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'space_icons',
        columns: [
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'icon',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'spaces',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'archivedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_archive',
        columns: [
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'archivedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_attachment_deletions',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'size',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'retryAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_attachments',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'mediaType',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'size',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'createdBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'detachedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_claims',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'chatId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'runId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'actor',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'state',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'reason',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_comment_edits',
        columns: [
            {
                name: 'commentId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'editedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_comments',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'author',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'body',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_deps',
        columns: [
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'dependsOnId',
                type: 'TEXT',
                pk: 2,
            },
        ],
    },
    {
        name: 'task_events',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'actor',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'kind',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'field',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'fromValue',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'toValue',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_label_links',
        columns: [
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'labelId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_labels',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'color',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_local_chats',
        columns: [
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'ownerUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'localChatId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'runStatus',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_locations',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'chatId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'runId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'path',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'prUrl',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_references',
        columns: [
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 2,
            },
            {
                name: 'folderId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'path',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'kind',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'url',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'title',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_spaces',
        columns: [
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'prefix',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'nextNumber',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_statuses',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'category',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'task_assignees',
        columns: [
            {
                name: 'taskId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'position',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'kind',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'assigneeId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'tasks',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'number',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'title',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'description',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'statusId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'parentId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'assigneeUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdBy',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'closedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'priority',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'estimate',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'teams',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'user_machine_preferences',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'enabled',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'user_profiles',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'avatar',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'users',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'disabledAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'preferred_locale',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'workspace_grant_epochs',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'epoch',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'workspace_user_epochs',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'epoch',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'client_trust',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'approvedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'epoch',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'client_trust_anchors',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'credentialHash',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'client_trust_requests',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'clientId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'clientEpoch',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'hash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'issuerId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'issuerEpoch',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'recovery',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'recoveryEmail',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'matchNumber',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'matchAttempts',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'codeRevision',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'session_metadata',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'userAgent',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'platform',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'idempotency_keys',
        columns: [
            {
                name: 'scope',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'principalKey',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'key',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'route',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'requestHash',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'response',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'expiresAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'organization_mcp_servers',
        columns: [
            {
                name: 'id',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'teamId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'spaceId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'scopeKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'name',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'nameLower',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'transport',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'enabled',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'command',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'args',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'envEncrypted',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'envKeys',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'url',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'headersEncrypted',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'headerNames',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'hasBearerToken',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'createdByUserId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'user_mcp_preferences',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'serverId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'enabled',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'usage_sources',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'sourceId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'startedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'usage_periods',
        columns: [
            {
                name: 'userId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'sourceId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'period',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'digest',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'value',
                type: 'TEXT',
                pk: 0,
            },
        ],
    },
    {
        name: 'push_registrations',
        columns: [
            {
                name: 'credentialId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'platform',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'appId',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'token',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'locale',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'scope',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'replies',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'completionSound',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'attentionSound',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'drawsStatus',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'push_deliveries',
        columns: [
            {
                name: 'credentialId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 2,
            },
            {
                name: 'chatId',
                type: 'TEXT',
                pk: 3,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'active',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'push_sync_state',
        columns: [
            {
                name: 'machineId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'revision',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'web_push_keys',
        columns: [
            {
                name: 'id',
                type: 'INTEGER',
                pk: 1,
            },
            {
                name: 'publicKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'privateKey',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'subject',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'createdAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
    {
        name: 'web_push_registrations',
        columns: [
            {
                name: 'sessionId',
                type: 'TEXT',
                pk: 1,
            },
            {
                name: 'endpoint',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'p256dh',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'auth',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'locale',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'scope',
                type: 'TEXT',
                pk: 0,
            },
            {
                name: 'replies',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'completionSound',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'attentionSound',
                type: 'INTEGER',
                pk: 0,
            },
            {
                name: 'updatedAt',
                type: 'INTEGER',
                pk: 0,
            },
        ],
    },
];
