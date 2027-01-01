import { MCP_SERVER_NAME, MCP_TRANSPORTS, RESERVED_MCP_SERVER_NAME } from '@clowdy/protocol';

import { databaseNumber, queryAll, queryOne } from './database';
import { BackendError } from './errors';
import { isUniqueViolation } from './memory';
import { BackendSecretBox } from './secretBox';
import { recordAuditEvent } from './store/audit';
import { assertChatOwner } from './tasks';

import type {
    BackendMcpServer,
    BackendMcpServerInput,
    BackendMcpServerPatch,
    BackendPrincipal,
    BackendResourceAccess,
    BackendRuntimeMcpServer,
    BackendSpaceId,
    BackendTeamId,
    McpTransport,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendMachines } from './machines';
import type { BackendStore } from './store';
import type { BackendExecution } from './tasks';

const MAX_ORG_MCP_SERVERS = 200;
const MAX_COMMAND_LENGTH = 1024;
const MAX_ARGS_COUNT = 128;
const MAX_ARG_LENGTH = 4096;
const MAX_ENV_ENTRIES = 128;
const MAX_ENV_KEY_LENGTH = 256;
const MAX_SECRET_VALUE_LENGTH = 16_384;
const MAX_URL_LENGTH = 2048;
const MAX_HEADER_ENTRIES = 64;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;

interface McpServerRow {
    id: string;
    teamId: string;
    spaceId: string | null;
    scopeKey: string;
    name: string;
    nameLower: string;
    transport: McpTransport;
    enabled: number | bigint;
    command: string | null;
    args: string | null;
    envEncrypted: string | null;
    envKeys: string | null;
    url: string | null;
    headersEncrypted: string | null;
    headerNames: string | null;
    hasBearerToken: number | bigint;
    createdByUserId: string;
    createdAt: number | bigint;
    updatedAt: number | bigint;
}

const COLUMNS = `id, "teamId", "spaceId", "scopeKey", name, "nameLower", transport, enabled, command, args,
    "envEncrypted", "envKeys", url, "headersEncrypted", "headerNames", "hasBearerToken",
    "createdByUserId", "createdAt", "updatedAt"`;

function invalid(detail: string): BackendError {
    return new BackendError('invalid', detail);
}

function validateName(raw: unknown): { name: string; nameLower: string } {
    if (typeof raw !== 'string') throw invalid('Server name is required');
    const name = raw.trim();
    if (!MCP_SERVER_NAME.test(name)) {
        throw invalid('Server name may only use letters, digits, _ and -');
    }
    const nameLower = name.toLowerCase();
    if (nameLower === RESERVED_MCP_SERVER_NAME) {
        throw invalid(`The name "${RESERVED_MCP_SERVER_NAME}" is reserved`);
    }
    return { name, nameLower };
}

function validateTransport(raw: unknown): McpTransport {
    if (typeof raw !== 'string' || !(MCP_TRANSPORTS as readonly string[]).includes(raw)) {
        throw invalid('Unsupported MCP transport');
    }
    return raw as McpTransport;
}

function validateCommand(raw: unknown): string {
    if (typeof raw !== 'string') throw invalid('Command is required for stdio servers');
    const command = raw.trim();
    if (!command || command.length > MAX_COMMAND_LENGTH || /[\0\r\n]/.test(command)) {
        throw invalid('Command is not valid');
    }
    return command;
}

function validateArgs(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > MAX_ARGS_COUNT) {
        throw invalid('Arguments must be a list of strings');
    }
    const out: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string' || item.length > MAX_ARG_LENGTH || item.includes('\0')) {
            throw invalid('Arguments must contain valid strings');
        }
        const trimmed = item.trim();
        if (trimmed) out.push(trimmed);
    }
    return out.length > 0 ? out : undefined;
}

function validateUrl(raw: unknown): string {
    if (typeof raw !== 'string') throw invalid('URL is required for HTTP servers');
    const url = raw.trim();
    if (!url || url.length > MAX_URL_LENGTH || /[\0\r\n]/.test(url)) {
        throw invalid('URL is not valid');
    }
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw invalid('URL is not valid');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw invalid('HTTP MCP server URL must use http or https');
    }
    return url;
}

function validateEnvMap(
    raw: Record<string, string | null>,
    existing: Record<string, string> | null
): Record<string, string> {
    const entries = Object.entries(raw);
    if (entries.length > MAX_ENV_ENTRIES) {
        throw invalid(`At most ${MAX_ENV_ENTRIES} environment variables are allowed`);
    }
    const out: Record<string, string> = {};
    for (const [rawKey, value] of entries) {
        const key = rawKey.trim();
        if (!key || key.length > MAX_ENV_KEY_LENGTH || /[=\0\r\n]/.test(key)) {
            throw invalid('Environment variable name is not valid');
        }
        if (Object.hasOwn(out, key)) {
            throw invalid(`Duplicate environment variable "${key}"`);
        }
        if (value === null) {
            if (!existing || !Object.hasOwn(existing, key)) {
                throw invalid(`Cannot preserve unknown environment variable "${key}"`);
            }
            out[key] = existing[key]!;
        } else if (typeof value === 'string') {
            if (value.length > MAX_SECRET_VALUE_LENGTH || value.includes('\0')) {
                throw invalid(`Environment variable "${key}" value is not valid`);
            }
            out[key] = value;
        } else {
            throw invalid(`Environment variable "${key}" value is not valid`);
        }
    }
    return out;
}

function validateHeadersMap(
    raw: Record<string, string | null>,
    existing: Record<string, string> | null
): Record<string, string> {
    const entries = Object.entries(raw);
    if (entries.length > MAX_HEADER_ENTRIES) {
        throw invalid(`At most ${MAX_HEADER_ENTRIES} headers are allowed`);
    }
    const existingByLower = new Map<string, string>();
    if (existing) {
        for (const [k, v] of Object.entries(existing)) {
            existingByLower.set(k.toLowerCase(), v);
        }
    }
    const seenLower = new Set<string>();
    const out: Record<string, string> = {};
    for (const [rawKey, value] of entries) {
        const key = rawKey.trim();
        if (!HEADER_NAME_PATTERN.test(key)) {
            throw invalid('Header name is not valid');
        }
        const lower = key.toLowerCase();
        if (seenLower.has(lower)) {
            throw invalid(`Duplicate header "${key}"`);
        }
        seenLower.add(lower);
        if (value === null) {
            const saved = existingByLower.get(lower);
            if (saved === undefined) {
                throw invalid(`Cannot preserve unknown header "${key}"`);
            }
            out[key] = saved;
        } else if (typeof value === 'string') {
            if (value.length > MAX_SECRET_VALUE_LENGTH || /[\0\r\n]/.test(value)) {
                throw invalid(`Header "${key}" value is not valid`);
            }
            out[key] = value;
        } else {
            throw invalid(`Header "${key}" value is not valid`);
        }
    }
    return out;
}

function hasBearerTokenHeader(headers: Record<string, string> | undefined): boolean {
    if (!headers) return false;
    const authEntries = Object.entries(headers).filter(([name]) => name.toLowerCase() === 'authorization');
    if (authEntries.length !== 1) return false;
    return /^Bearer[ \t]+\S+$/i.test(authEntries[0]![1].trim());
}

function hasStaticAuthorizationHeader(headers: Record<string, string> | undefined): boolean {
    return Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'authorization');
}

function parseStringArray(raw: string | null): string[] | undefined {
    if (!raw) return undefined;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return undefined;
        const out = parsed.filter((item): item is string => typeof item === 'string');
        return out.length > 0 ? out : undefined;
    } catch {
        return undefined;
    }
}

function formatServer(
    row: McpServerRow,
    policy: Pick<BackendResourceAccess, 'mode' | 'userIds'>,
    flags: { canUse: boolean; canManage: boolean; accountEnabled: boolean }
): BackendMcpServer {
    const isStdio = row.transport === 'stdio';
    const args = isStdio ? parseStringArray(row.args) : undefined;
    const envKeys = isStdio ? parseStringArray(row.envKeys) : undefined;
    const headerNames = !isStdio ? parseStringArray(row.headerNames) : undefined;

    return {
        id: row.id,
        teamId: row.teamId,
        spaceId: row.spaceId,
        name: row.name,
        transport: row.transport,
        enabled: Boolean(databaseNumber(row.enabled)),
        ...(isStdio
            ? {
                  ...(row.command !== null && { command: row.command }),
                  ...(args && { args }),
                  ...(envKeys && { envKeys }),
              }
            : {
                  ...(row.url !== null && { url: row.url }),
                  ...(headerNames && { headerNames }),
                  hasBearerToken: Boolean(databaseNumber(row.hasBearerToken)),
              }),
        access: {
            mode: policy.mode,
            userIds: flags.canManage ? policy.userIds : [],
        },
        canUse: flags.canUse,
        canManage: flags.canManage,
        accountEnabled: flags.accountEnabled,
        createdByUserId: row.createdByUserId,
        createdAt: databaseNumber(row.createdAt),
        updatedAt: databaseNumber(row.updatedAt),
    };
}

/**
 * Manages organization-wide and Space-shared MCP servers with AES-256-GCM encrypted static secrets,
 * `BackendResourceAccess` (`resourceType: 'mcp'`), per-user account toggles, and worker-only runtime decryption.
 */
export class BackendMcpService {
    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines,
        private readonly secretBox = new BackendSecretBox(store.directory)
    ) {}

    private async isPersonalOrganization(tx: BackendTransaction, teamId: string): Promise<boolean> {
        return Boolean(await queryOne(tx, 'SELECT 1 FROM personal_organizations WHERE "teamId"=$1', [teamId]));
    }

    private async assertTeamExists(tx: BackendTransaction, teamId: string): Promise<void> {
        if (!(await queryOne(tx, 'SELECT 1 FROM teams WHERE id=$1', [teamId]))) {
            throw new BackendError('not_found', 'Organization not found');
        }
    }

    private async assertSpaceBelongsToTeam(tx: BackendTransaction, teamId: string, spaceId: string): Promise<void> {
        const space = await queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [spaceId]);
        if (!space || space.teamId !== teamId) {
            throw new BackendError('not_found', 'Space not found');
        }
    }

    private async loadPreferences(
        tx: BackendTransaction,
        userId: string,
        serverIds: readonly string[]
    ): Promise<Map<string, boolean>> {
        const map = new Map<string, boolean>();
        if (!serverIds.length) return map;
        const placeholders = serverIds.map((_, index) => `$${index + 2}`).join(',');
        const rows = await queryAll<{ serverId: string; enabled: number | bigint }>(
            tx,
            `SELECT "serverId", enabled FROM user_mcp_preferences WHERE "userId"=$1 AND "serverId" IN (${placeholders})`,
            [userId, ...serverIds]
        );
        for (const row of rows) {
            map.set(row.serverId, Boolean(databaseNumber(row.enabled)));
        }
        return map;
    }

    private async resolveSpaceEffectiveUser(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: BackendSpaceId,
        execution: BackendExecution
    ): Promise<{ teamId: BackendTeamId; effectiveUserId: string }> {
        const { space, machine } = await this.store.spaceFor(tx, actor, spaceId);
        if (actor.kind === 'client') {
            return { teamId: space.teamId, effectiveUserId: actor.userId };
        }
        if (actor.kind !== 'worker' || !machine) {
            throw new BackendError('forbidden');
        }
        if (execution.ownerUserId !== undefined) {
            await assertChatOwner(this.store, this.machines, tx, machine.id, execution.ownerUserId, spaceId);
            return { teamId: space.teamId, effectiveUserId: execution.ownerUserId };
        }
        if (!(await this.store.access.canUseSpace(tx, spaceId, machine.ownerUserId))) {
            throw new BackendError('forbidden');
        }
        return { teamId: space.teamId, effectiveUserId: machine.ownerUserId };
    }

    async listForTeam(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: BackendTeamId,
        options: { spaceId?: BackendSpaceId } = {}
    ): Promise<{ servers: BackendMcpServer[] }> {
        await this.store.assertTeam(tx, actor, teamId);
        await this.assertTeamExists(tx, teamId);
        if (await this.isPersonalOrganization(tx, teamId)) {
            return { servers: [] };
        }

        const isAdmin =
            actor.kind === 'admin' ||
            (actor.kind === 'client' && (await this.store.access.isAdmin(tx, teamId, actor.userId)));

        if (options.spaceId !== undefined) {
            await this.assertSpaceBelongsToTeam(tx, teamId, options.spaceId);
            if (!isAdmin && actor.kind === 'client') {
                if (!(await this.store.access.canUseSpace(tx, options.spaceId, actor.userId))) {
                    throw new BackendError('forbidden');
                }
            }
        }

        const rows =
            options.spaceId !== undefined
                ? await queryAll<McpServerRow>(
                      tx,
                      `SELECT ${COLUMNS} FROM organization_mcp_servers
                       WHERE "teamId"=$1 AND "spaceId"=$2
                       ORDER BY "nameLower" ASC, id ASC`,
                      [teamId, options.spaceId]
                  )
                : await queryAll<McpServerRow>(
                      tx,
                      `SELECT ${COLUMNS} FROM organization_mcp_servers
                       WHERE "teamId"=$1
                       ORDER BY CASE WHEN "spaceId" IS NULL THEN 0 ELSE 1 END ASC, "nameLower" ASC, "spaceId" ASC, id ASC`,
                      [teamId]
                  );

        if (!rows.length) return { servers: [] };

        const policies = new Map(
            (await this.store.resourceAccess.listResourcesForTeam(tx, teamId, 'mcp')).map(item => [
                item.resourceId,
                item,
            ])
        );
        const prefs =
            actor.kind === 'client'
                ? await this.loadPreferences(
                      tx,
                      actor.userId,
                      rows.map(row => row.id)
                  )
                : new Map<string, boolean>();
        const accessibleSpaces =
            !isAdmin && actor.kind === 'client' ? await this.store.access.spaceIdsIn(tx, teamId, actor.userId) : null;

        const servers: BackendMcpServer[] = [];
        for (const row of rows) {
            const policy = policies.get(row.id) ?? { mode: 'selected' as const, userIds: [] };
            const canUse =
                actor.kind === 'client'
                    ? await this.store.resourceAccess.canUseResource(tx, teamId, 'mcp', row.id, actor.userId)
                    : false;
            if (!isAdmin) {
                if (!canUse) continue;
                if (!Boolean(databaseNumber(row.enabled))) continue;
                if (row.spaceId !== null && accessibleSpaces && !accessibleSpaces.has(row.spaceId)) continue;
            }
            servers.push(
                formatServer(row, policy, {
                    canUse,
                    canManage: isAdmin,
                    accountEnabled: prefs.get(row.id) ?? true,
                })
            );
        }
        return { servers };
    }

    async create(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: BackendTeamId,
        input: BackendMcpServerInput
    ): Promise<BackendMcpServer> {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') {
            throw new BackendError('forbidden');
        }
        await this.store.assertTeamAdmin(tx, actor, teamId);
        await this.assertTeamExists(tx, teamId);
        if (await this.isPersonalOrganization(tx, teamId)) {
            throw invalid('Personal organizations cannot share MCP servers');
        }

        const countRow = await queryOne<{ count: number | bigint }>(
            tx,
            'SELECT COUNT(*) AS count FROM organization_mcp_servers WHERE "teamId"=$1',
            [teamId]
        );
        if (databaseNumber(countRow?.count ?? 0) >= MAX_ORG_MCP_SERVERS) {
            throw invalid(`An organization can have at most ${MAX_ORG_MCP_SERVERS} shared MCP servers`);
        }

        const spaceId = input.spaceId ?? null;
        if (spaceId !== null) {
            await this.assertSpaceBelongsToTeam(tx, teamId, spaceId);
        }
        const scopeKey = spaceId ?? '';
        const { name, nameLower } = validateName(input.name);
        const transport = validateTransport(input.transport);
        const enabled = input.enabled ?? true;
        if (typeof enabled !== 'boolean') throw invalid('Enabled must be a boolean');

        const id = `mcp_${crypto.randomUUID()}`;
        const now = Date.now();

        let command: string | null = null;
        let argsJson: string | null = null;
        let envEncrypted: string | null = null;
        let envKeysJson: string | null = null;
        let url: string | null = null;
        let headersEncrypted: string | null = null;
        let headerNamesJson: string | null = null;
        let hasBearerToken = 0;

        if (transport === 'stdio') {
            command = validateCommand(input.command);
            const args = validateArgs(input.args);
            argsJson = args ? JSON.stringify(args) : null;
            if (input.env !== undefined) {
                const env = validateEnvMap(input.env, null);
                const keys = Object.keys(env).sort();
                if (keys.length > 0) {
                    envEncrypted = this.secretBox.sealJson(env, { teamId, serverId: id, field: 'env' });
                    envKeysJson = JSON.stringify(keys);
                }
            }
        } else {
            url = validateUrl(input.url);
            if (input.headers !== undefined) {
                const headers = validateHeadersMap(input.headers, null);
                const names = Object.keys(headers).sort();
                if (names.length > 0) {
                    headersEncrypted = this.secretBox.sealJson(headers, { teamId, serverId: id, field: 'headers' });
                    headerNamesJson = JSON.stringify(names);
                    hasBearerToken = hasBearerTokenHeader(headers) ? 1 : 0;
                }
            }
        }

        if (
            await queryOne(
                tx,
                'SELECT 1 FROM organization_mcp_servers WHERE "teamId"=$1 AND "scopeKey"=$2 AND "nameLower"=$3',
                [teamId, scopeKey, nameLower]
            )
        ) {
            throw new BackendError('conflict', `An MCP server named "${name}" already exists in this scope`);
        }

        try {
            await tx.execute(
                `INSERT INTO organization_mcp_servers (
                    id, "teamId", "spaceId", "scopeKey", name, "nameLower", transport, enabled,
                    command, args, "envEncrypted", "envKeys", url, "headersEncrypted", "headerNames",
                    "hasBearerToken", "createdByUserId", "createdAt", "updatedAt"
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
                [
                    id,
                    teamId,
                    spaceId,
                    scopeKey,
                    name,
                    nameLower,
                    transport,
                    enabled ? 1 : 0,
                    command,
                    argsJson,
                    envEncrypted,
                    envKeysJson,
                    url,
                    headersEncrypted,
                    headerNamesJson,
                    hasBearerToken,
                    actor.userId,
                    now,
                    now,
                ]
            );
        } catch (error) {
            if (isUniqueViolation(error)) {
                throw new BackendError('conflict', `An MCP server named "${name}" already exists in this scope`);
            }
            throw error;
        }

        const policy = await this.store.resourceAccess.setAccess(
            tx,
            actor,
            teamId,
            'mcp',
            id,
            input.access ?? { mode: 'all' }
        );

        await recordAuditEvent(tx, actor, 'mcp.created', teamId, null, {
            serverId: id,
            spaceId,
            name,
            transport,
            enabled,
        });

        const row: McpServerRow = {
            id,
            teamId,
            spaceId,
            scopeKey,
            name,
            nameLower,
            transport,
            enabled: enabled ? 1 : 0,
            command,
            args: argsJson,
            envEncrypted,
            envKeys: envKeysJson,
            url,
            headersEncrypted,
            headerNames: headerNamesJson,
            hasBearerToken,
            createdByUserId: actor.userId,
            createdAt: now,
            updatedAt: now,
        };
        const canUse = await this.store.resourceAccess.canUseResource(tx, teamId, 'mcp', id, actor.userId);
        return formatServer(row, policy, { canUse, canManage: true, accountEnabled: true });
    }

    async update(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: BackendTeamId,
        serverId: string,
        patch: BackendMcpServerPatch
    ): Promise<BackendMcpServer> {
        await this.store.assertTeamAdmin(tx, actor, teamId);
        await this.assertTeamExists(tx, teamId);
        if (await this.isPersonalOrganization(tx, teamId)) {
            throw invalid('Personal organizations cannot share MCP servers');
        }
        if (Object.keys(patch).length === 0) {
            throw invalid('At least one field must be updated');
        }

        const existing = await queryOne<McpServerRow>(
            tx,
            `SELECT ${COLUMNS} FROM organization_mcp_servers WHERE id=$1 AND "teamId"=$2`,
            [serverId, teamId]
        );
        if (!existing) {
            throw new BackendError('not_found', 'MCP server not found');
        }

        const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : existing.spaceId;
        if (nextSpaceId !== null) {
            await this.assertSpaceBelongsToTeam(tx, teamId, nextSpaceId);
        }
        const nextScopeKey = nextSpaceId ?? '';

        const { name: nextName, nameLower: nextNameLower } =
            patch.name !== undefined
                ? validateName(patch.name)
                : { name: existing.name, nameLower: existing.nameLower };

        const nextTransport = patch.transport !== undefined ? validateTransport(patch.transport) : existing.transport;
        const nextEnabled = patch.enabled !== undefined ? patch.enabled : Boolean(databaseNumber(existing.enabled));
        if (typeof nextEnabled !== 'boolean') throw invalid('Enabled must be a boolean');

        let nextCommand: string | null = null;
        let nextArgsJson: string | null = null;
        let nextEnvEncrypted: string | null = null;
        let nextEnvKeysJson: string | null = null;
        let nextUrl: string | null = null;
        let nextHeadersEncrypted: string | null = null;
        let nextHeaderNamesJson: string | null = null;
        let nextHasBearerToken = 0;

        if (nextTransport === 'stdio') {
            nextCommand =
                patch.command !== undefined
                    ? validateCommand(patch.command)
                    : existing.transport === 'stdio' && existing.command !== null
                      ? existing.command
                      : validateCommand(undefined);

            if (patch.args !== undefined) {
                const args = validateArgs(patch.args);
                nextArgsJson = args ? JSON.stringify(args) : null;
            } else if (existing.transport === 'stdio') {
                nextArgsJson = existing.args;
            }

            if (patch.env === undefined) {
                if (existing.transport === 'stdio') {
                    nextEnvEncrypted = existing.envEncrypted;
                    nextEnvKeysJson = existing.envKeys;
                }
            } else {
                const existingEnv =
                    existing.transport === 'stdio' && existing.envEncrypted
                        ? this.secretBox.openJson(existing.envEncrypted, { teamId, serverId, field: 'env' })
                        : null;
                const merged = validateEnvMap(patch.env, existingEnv);
                const keys = Object.keys(merged).sort();
                if (keys.length > 0) {
                    nextEnvEncrypted = this.secretBox.sealJson(merged, { teamId, serverId, field: 'env' });
                    nextEnvKeysJson = JSON.stringify(keys);
                }
            }
        } else {
            nextUrl =
                patch.url !== undefined
                    ? validateUrl(patch.url)
                    : existing.transport === 'http' && existing.url !== null
                      ? existing.url
                      : validateUrl(undefined);

            if (patch.headers === undefined) {
                if (existing.transport === 'http') {
                    nextHeadersEncrypted = existing.headersEncrypted;
                    nextHeaderNamesJson = existing.headerNames;
                    nextHasBearerToken = databaseNumber(existing.hasBearerToken);
                }
            } else {
                const existingHeaders =
                    existing.transport === 'http' && existing.headersEncrypted
                        ? this.secretBox.openJson(existing.headersEncrypted, { teamId, serverId, field: 'headers' })
                        : null;
                const merged = validateHeadersMap(patch.headers, existingHeaders);
                const names = Object.keys(merged).sort();
                if (names.length > 0) {
                    nextHeadersEncrypted = this.secretBox.sealJson(merged, { teamId, serverId, field: 'headers' });
                    nextHeaderNamesJson = JSON.stringify(names);
                    nextHasBearerToken = hasBearerTokenHeader(merged) ? 1 : 0;
                }
            }
        }

        if (
            (nextScopeKey !== existing.scopeKey || nextNameLower !== existing.nameLower) &&
            (await queryOne(
                tx,
                'SELECT 1 FROM organization_mcp_servers WHERE "teamId"=$1 AND "scopeKey"=$2 AND "nameLower"=$3 AND id<>$4',
                [teamId, nextScopeKey, nextNameLower, serverId]
            ))
        ) {
            throw new BackendError('conflict', `An MCP server named "${nextName}" already exists in this scope`);
        }

        const updatedAt = Date.now();
        try {
            await tx.execute(
                `UPDATE organization_mcp_servers
                 SET "spaceId"=$1, "scopeKey"=$2, name=$3, "nameLower"=$4, transport=$5, enabled=$6,
                     command=$7, args=$8, "envEncrypted"=$9, "envKeys"=$10,
                     url=$11, "headersEncrypted"=$12, "headerNames"=$13, "hasBearerToken"=$14,
                     "updatedAt"=$15
                 WHERE id=$16 AND "teamId"=$17`,
                [
                    nextSpaceId,
                    nextScopeKey,
                    nextName,
                    nextNameLower,
                    nextTransport,
                    nextEnabled ? 1 : 0,
                    nextCommand,
                    nextArgsJson,
                    nextEnvEncrypted,
                    nextEnvKeysJson,
                    nextUrl,
                    nextHeadersEncrypted,
                    nextHeaderNamesJson,
                    nextHasBearerToken,
                    updatedAt,
                    serverId,
                    teamId,
                ]
            );
        } catch (error) {
            if (isUniqueViolation(error)) {
                throw new BackendError('conflict', `An MCP server named "${nextName}" already exists in this scope`);
            }
            throw error;
        }

        const policy =
            patch.access !== undefined
                ? await this.store.resourceAccess.setAccess(tx, actor, teamId, 'mcp', serverId, patch.access)
                : await this.store.resourceAccess.getAccess(tx, actor, teamId, 'mcp', serverId);

        await recordAuditEvent(tx, actor, 'mcp.updated', teamId, null, {
            serverId,
            spaceId: nextSpaceId,
            name: nextName,
            transport: nextTransport,
            enabled: nextEnabled,
        });

        const updatedRow: McpServerRow = {
            ...existing,
            spaceId: nextSpaceId,
            scopeKey: nextScopeKey,
            name: nextName,
            nameLower: nextNameLower,
            transport: nextTransport,
            enabled: nextEnabled ? 1 : 0,
            command: nextCommand,
            args: nextArgsJson,
            envEncrypted: nextEnvEncrypted,
            envKeys: nextEnvKeysJson,
            url: nextUrl,
            headersEncrypted: nextHeadersEncrypted,
            headerNames: nextHeaderNamesJson,
            hasBearerToken: nextHasBearerToken,
            updatedAt,
        };
        const canUse =
            actor.kind === 'client'
                ? await this.store.resourceAccess.canUseResource(tx, teamId, 'mcp', serverId, actor.userId)
                : false;
        const prefs =
            actor.kind === 'client'
                ? await this.loadPreferences(tx, actor.userId, [serverId])
                : new Map<string, boolean>();
        return formatServer(updatedRow, policy, {
            canUse,
            canManage: true,
            accountEnabled: prefs.get(serverId) ?? true,
        });
    }

    async remove(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: BackendTeamId,
        serverId: string
    ): Promise<{ ok: true }> {
        await this.store.assertTeamAdmin(tx, actor, teamId);
        await this.assertTeamExists(tx, teamId);
        if (await this.isPersonalOrganization(tx, teamId)) {
            throw invalid('Personal organizations cannot share MCP servers');
        }

        const existing = await queryOne<{ id: string; spaceId: string | null; name: string }>(
            tx,
            'SELECT id, "spaceId", name FROM organization_mcp_servers WHERE id=$1 AND "teamId"=$2',
            [serverId, teamId]
        );
        if (!existing) {
            throw new BackendError('not_found', 'MCP server not found');
        }

        await this.store.resourceAccess.removeResourceEverywhere(tx, 'mcp', serverId);
        await tx.execute('DELETE FROM organization_mcp_servers WHERE id=$1 AND "teamId"=$2', [serverId, teamId]);

        await recordAuditEvent(tx, actor, 'mcp.deleted', teamId, null, {
            serverId,
            spaceId: existing.spaceId,
            name: existing.name,
        });

        return { ok: true };
    }

    async setAccountPreference(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        teamId: BackendTeamId,
        serverId: string,
        enabled: boolean
    ): Promise<BackendMcpServer> {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'client') {
            throw new BackendError('forbidden');
        }
        await this.store.assertTeam(tx, actor, teamId);
        await this.assertTeamExists(tx, teamId);
        if (await this.isPersonalOrganization(tx, teamId)) {
            throw invalid('Personal organizations cannot share MCP servers');
        }

        const row = await queryOne<McpServerRow>(
            tx,
            `SELECT ${COLUMNS} FROM organization_mcp_servers WHERE id=$1 AND "teamId"=$2`,
            [serverId, teamId]
        );
        if (!row) {
            throw new BackendError('not_found', 'MCP server not found');
        }

        const isAdmin = await this.store.access.isAdmin(tx, teamId, actor.userId);
        const canUse = await this.store.resourceAccess.canUseResource(tx, teamId, 'mcp', serverId, actor.userId);
        if (!isAdmin) {
            if (!canUse || !Boolean(databaseNumber(row.enabled))) {
                throw new BackendError('not_found', 'MCP server not found');
            }
            if (row.spaceId !== null && !(await this.store.access.canUseSpace(tx, row.spaceId, actor.userId))) {
                throw new BackendError('not_found', 'MCP server not found');
            }
        }

        const updatedAt = Date.now();
        await tx.execute(
            `INSERT INTO user_mcp_preferences ("userId", "serverId", enabled, "updatedAt")
             VALUES ($1,$2,$3,$4)
             ON CONFLICT("userId","serverId")
             DO UPDATE SET enabled=excluded.enabled, "updatedAt"=excluded."updatedAt"`,
            [actor.userId, serverId, enabled ? 1 : 0, updatedAt]
        );

        const policies = await this.store.resourceAccess.listSharesForResource(tx, 'mcp', serverId);
        const policy = policies.find(item => item.teamId === teamId) ?? { mode: 'selected' as const, userIds: [] };
        return formatServer(row, policy, {
            canUse,
            canManage: isAdmin,
            accountEnabled: enabled,
        });
    }

    async listForSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: BackendSpaceId,
        execution: BackendExecution = {}
    ): Promise<{ servers: BackendMcpServer[]; teamName: string }> {
        const { teamId, effectiveUserId } = await this.resolveSpaceEffectiveUser(tx, actor, spaceId, execution);
        const team = await queryOne<{ name: string }>(tx, 'SELECT name FROM teams WHERE id=$1', [teamId]);
        const teamName = team?.name ?? '';
        if (await this.isPersonalOrganization(tx, teamId)) {
            return { servers: [], teamName };
        }

        const isAdmin = await this.store.access.isAdmin(tx, teamId, effectiveUserId);
        const rows = await queryAll<McpServerRow>(
            tx,
            `SELECT ${COLUMNS} FROM organization_mcp_servers
             WHERE "teamId"=$1 AND ("spaceId" IS NULL OR "spaceId"=$2)
             ORDER BY CASE WHEN "spaceId" IS NULL THEN 0 ELSE 1 END ASC, "nameLower" ASC, id ASC`,
            [teamId, spaceId]
        );
        if (!rows.length) return { servers: [], teamName };

        const policies = new Map(
            (await this.store.resourceAccess.listResourcesForTeam(tx, teamId, 'mcp')).map(item => [
                item.resourceId,
                item,
            ])
        );
        const prefs = await this.loadPreferences(
            tx,
            effectiveUserId,
            rows.map(row => row.id)
        );

        const servers: BackendMcpServer[] = [];
        for (const row of rows) {
            const policy = policies.get(row.id) ?? { mode: 'selected' as const, userIds: [] };
            const canUse = await this.store.resourceAccess.canUseResource(tx, teamId, 'mcp', row.id, effectiveUserId);
            if (!isAdmin && (!canUse || !Boolean(databaseNumber(row.enabled)))) {
                continue;
            }
            servers.push(
                formatServer(row, policy, {
                    canUse,
                    canManage: isAdmin,
                    accountEnabled: prefs.get(row.id) ?? true,
                })
            );
        }
        return { servers, teamName };
    }

    async runtimeForSpace(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: BackendSpaceId,
        execution: BackendExecution = {}
    ): Promise<{ servers: BackendRuntimeMcpServer[] }> {
        if (actor.backendId !== this.store.backendId || actor.kind !== 'worker') {
            throw new BackendError('forbidden', 'Runtime MCP configuration is only available to workers');
        }
        const { teamId, effectiveUserId } = await this.resolveSpaceEffectiveUser(tx, actor, spaceId, execution);
        if (await this.isPersonalOrganization(tx, teamId)) {
            return { servers: [] };
        }

        const rows = await queryAll<McpServerRow>(
            tx,
            `SELECT ${COLUMNS} FROM organization_mcp_servers
             WHERE "teamId"=$1 AND ("spaceId" IS NULL OR "spaceId"=$2) AND enabled=1
             ORDER BY CASE WHEN "spaceId" IS NULL THEN 0 ELSE 1 END ASC, "nameLower" ASC, id ASC`,
            [teamId, spaceId]
        );
        if (!rows.length) return { servers: [] };

        const prefs = await this.loadPreferences(
            tx,
            effectiveUserId,
            rows.map(row => row.id)
        );

        const servers: BackendRuntimeMcpServer[] = [];
        for (const row of rows) {
            if (prefs.get(row.id) === false) continue;
            const canUse = await this.store.resourceAccess.canUseResource(tx, teamId, 'mcp', row.id, effectiveUserId);
            if (!canUse) continue;

            if (row.transport === 'stdio') {
                const args = parseStringArray(row.args);
                const env = row.envEncrypted
                    ? this.secretBox.openJson(row.envEncrypted, { teamId, serverId: row.id, field: 'env' })
                    : undefined;
                servers.push({
                    id: row.id,
                    name: row.name,
                    transport: 'stdio',
                    enabled: true,
                    teamId: row.teamId,
                    spaceId: row.spaceId,
                    level: row.spaceId === null ? 'organization' : 'space',
                    ...(row.command !== null && { command: row.command }),
                    ...(args && { args }),
                    ...(env && Object.keys(env).length > 0 && { env }),
                });
            } else {
                const headers = row.headersEncrypted
                    ? this.secretBox.openJson(row.headersEncrypted, { teamId, serverId: row.id, field: 'headers' })
                    : undefined;
                servers.push({
                    id: row.id,
                    name: row.name,
                    transport: 'http',
                    enabled: true,
                    teamId: row.teamId,
                    spaceId: row.spaceId,
                    level: row.spaceId === null ? 'organization' : 'space',
                    ...(row.url !== null && { url: row.url }),
                    ...(headers && Object.keys(headers).length > 0 && { headers }),
                    hasStaticAuth: hasStaticAuthorizationHeader(headers),
                });
            }
        }
        return { servers };
    }
}
