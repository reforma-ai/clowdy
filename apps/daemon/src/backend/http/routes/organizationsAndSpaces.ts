import { backendSettingsSchema, PREFERENCE_NAME } from '@clowdy/protocol';
import { z } from 'zod';

import { BackendError } from '../../errors';
import {
    importDeviceRoles,
    importRolesSchema,
    readOrganizationRoles,
    saveOrganizationRoles,
    saveRolesSchema,
} from '../../organizationRoles';
import { changePreferences, readPreferences } from '../../preferences';
import { OWN_ORGANIZATION_LIMIT } from '../../publicAccounts';
import {
    readAccountUsage,
    readUsageSource,
    setUsageSync,
    usagePeriodsSchema,
    usageSyncSchema,
    writeUsageSource,
} from '../../usage';
import {
    createMcpServerSchema,
    createOrganizationSchema,
    emptyBodySchema,
    issueInvitationSchema,
    mcpAccountPreferenceSchema,
    parseJson,
    patchMcpServerSchema,
    resourceAccessInputSchema,
    revokeInvitationSchema,
    roleSchema,
    safeNonNegativeInt,
    safePositiveInt,
    setMemberSchema,
    spaceAccessSchema,
} from '../validation';
import { AfterBackendCommit } from './types';

import type { BackendInvitationInput } from '@clowdy/protocol';
import type { BackendRouteServices, RouteEntry } from './types';

const githubGrantOperationSchema = z.enum(['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request']);
const githubAuthorizeOperationSchema = z.enum(['clone', 'fetch', 'push', 'create_pull_request']);

const bindGitHubInstallationSchema = z.strictObject({
    installationId: safePositiveInt,
    teamId: z.string().nullable(),
});

const putGitHubGrantSchema = z.strictObject({
    repository: z.string(),
    installationId: safePositiveInt,
    repositoryId: safePositiveInt,
    operations: z.array(githubGrantOperationSchema),
    // Validated against stored revision inside github.put so missing/stale values both return 409 conflict.
    revision: z.unknown().optional(),
});

const authorizeGitHubSchema = z.strictObject({
    identity: z.literal('team'),
    machineId: z.string(),
    operation: githubAuthorizeOperationSchema,
    repository: z.string(),
});

const settingsDocumentSchema = z.strictObject({
    values: backendSettingsSchema,
    revision: safeNonNegativeInt,
});

const createTeamSchema = z.strictObject({
    name: z.string(),
    adminUserId: z.string(),
});

const setMembershipSchema = z.strictObject({
    teamId: z.string(),
    userId: z.string(),
    role: roleSchema.nullable(),
    spaceAccess: spaceAccessSchema.optional(),
    spaceIds: z.array(z.string()).max(1000).optional(),
});

const spaceOrderSchema = z.strictObject({
    spaceIds: z.array(z.string().max(200)).max(2000),
    onlyIfUnset: z.boolean().optional(),
});

const preferencesSchema = z.strictObject({
    values: z.record(z.string().regex(PREFERENCE_NAME), z.unknown()),
    onlyIfUnset: z.boolean().optional(),
});

const createSpaceSchema = z
    .strictObject({
        teamId: z.string(),
        name: z.string().optional(),
        personal: z.boolean().optional(),
    })
    .refine(
        data =>
            (data.personal === true && data.name === undefined) || (typeof data.name === 'string' && !!data.name.trim())
    );

const transferSpaceSchema = z.strictObject({
    teamId: z.string(),
    name: z.string().refine(value => value.trim().length > 0),
    sourceBackendId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
    sourceSpaceId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
});

const patchSpaceSchema = z.strictObject({
    name: z.string().optional(),
    teamId: z.string().optional(),
});

export function organizationsAndSpacesRoutes(services: BackendRouteServices): RouteEntry[] {
    const {
        store,
        publicAccounts,
        publicAuth,
        github,
        idempotency,
        invitations,
        profiles,
        settings,
        memory,
        mcp,
        tunnel,
        hub,
    } = services;

    /** The memory routes of one scope: a Space's notes (its ID is the first parameter) or the caller's personal notes. */
    const memoryRoutes = (prefix: string, spaceOf: (params: string[]) => string | null): RouteEntry[] => {
        const at = (suffix = '') => new RegExp(`^${prefix}${suffix}$`);
        const noteOf = (params: string[]) => params[params.length - 1]!;
        const routeBase = (spaceId: string | null) =>
            spaceId === null ? '/v1/memory' : `/v1/spaces/${spaceId}/memory`;
        return [
            ['GET', at(), ({ tx, actor, params, execution }) => memory.list(tx, actor, spaceOf(params), execution)],
            [
                'POST',
                at(),
                async ({ tx, actor, params, body, execution, idempotencyKey }) => {
                    const spaceId = spaceOf(params);
                    const { idempotencyKey: bodyKey, ...payload } = body;
                    const key = idempotency.resolveKey(idempotencyKey, bodyKey);
                    if (!key) return memory.create(tx, actor, spaceId, payload, execution);
                    const scope = await memory.writeScope(tx, actor, spaceId, execution);
                    return idempotency.run(tx, {
                        scope,
                        actor,
                        key,
                        route: `POST ${routeBase(spaceId)}`,
                        payload,
                        work: () => memory.create(tx, actor, spaceId, payload, execution),
                    });
                },
            ],
            [
                'POST',
                at('/import'),
                ({ tx, actor, params, body, execution }) => memory.import(tx, actor, spaceOf(params), body, execution),
            ],
            [
                'GET',
                at('/([^/]+)'),
                ({ tx, actor, params, execution }) => memory.get(tx, actor, spaceOf(params), noteOf(params), execution),
            ],
            [
                'PATCH',
                at('/([^/]+)'),
                async ({ tx, actor, params, body, execution, idempotencyKey }) => {
                    const spaceId = spaceOf(params);
                    const note = noteOf(params);
                    const { idempotencyKey: bodyKey, ...payload } = body;
                    const key = idempotency.resolveKey(idempotencyKey, bodyKey);
                    if (!key) return memory.update(tx, actor, spaceId, note, payload, execution);
                    const scope = await memory.writeScope(tx, actor, spaceId, execution);
                    return idempotency.run(tx, {
                        scope,
                        actor,
                        key,
                        route: `PATCH ${routeBase(spaceId)}/${note}`,
                        payload,
                        work: () => memory.update(tx, actor, spaceId, note, payload, execution),
                    });
                },
            ],
            [
                'DELETE',
                at('/([^/]+)'),
                async ({ tx, actor, params, execution, idempotencyKey }) => {
                    const spaceId = spaceOf(params);
                    const note = noteOf(params);
                    const key = idempotency.resolveKey(idempotencyKey, undefined);
                    if (!key) return memory.remove(tx, actor, spaceId, note, execution);
                    const scope = await memory.writeScope(tx, actor, spaceId, execution);
                    return idempotency.run(tx, {
                        scope,
                        actor,
                        key,
                        route: `DELETE ${routeBase(spaceId)}/${note}`,
                        payload: null,
                        work: () => memory.remove(tx, actor, spaceId, note, execution),
                    });
                },
            ],
        ];
    };

    return [
        [
            'POST',
            /^\/v1\/github\/installations$/,
            async ({ tx, actor, body }) => {
                store.assertAdmin(actor);
                const { installationId, teamId } = parseJson(body, bindGitHubInstallationSchema);
                await github.bindInstallation(tx, actor, installationId, teamId);
                return { ok: true };
            },
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/github$/, ({ tx, actor, params: [space] }) => github.get(tx, actor, space!)],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/github$/,
            async ({ tx, actor, params: [space], body }) => {
                const { space: resolved } = await store.spaceFor(tx, actor, space!);
                await store.assertSpaceExists(tx, space!);
                if (actor.kind !== 'client' || !(await store.access.isAdmin(tx, resolved.teamId, actor.userId)))
                    throw new BackendError('forbidden');
                const input = parseJson(body, putGitHubGrantSchema);
                return github.put(tx, actor, space!, input);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/github\/authorizations$/,
            ({ tx, actor, params: [space], body }) =>
                github.authorize(tx, actor, space!, parseJson(body, authorizeGitHubSchema)),
        ],
        ['GET', /^\/v1\/preferences$/, ({ tx, actor }) => readPreferences(tx, store.backendId, actor)],
        [
            'PATCH',
            /^\/v1\/preferences$/,
            ({ tx, actor, body }) => changePreferences(tx, store.backendId, actor, parseJson(body, preferencesSchema)),
        ],
        ['GET', /^\/v1\/usage\/counts$/, ({ tx, actor }) => readAccountUsage(tx, store, actor)],
        [
            'PATCH',
            /^\/v1\/usage$/,
            ({ tx, actor, body }) => setUsageSync(tx, store, actor, parseJson(body, usageSyncSchema).sync),
        ],
        [
            'GET',
            /^\/v1\/usage\/sources\/([0-9a-f]{32})$/,
            ({ tx, actor, params: [source] }) => readUsageSource(tx, store, actor, source!),
        ],
        [
            'PUT',
            /^\/v1\/usage\/sources\/([0-9a-f]{32})$/,
            ({ tx, actor, params: [source], body }) =>
                writeUsageSource(tx, store, actor, source!, parseJson(body, usagePeriodsSchema)),
        ],
        ['GET', /^\/v1\/settings\/user$/, ({ tx, actor }) => settings.get(tx, actor, 'user')],
        [
            'PUT',
            /^\/v1\/settings\/user$/,
            ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return settings.put(tx, actor, 'user', undefined, parseJson(body, settingsDocumentSchema));
            },
        ],
        [
            'GET',
            /^\/v1\/teams\/([^/]+)\/settings$/,
            ({ tx, actor, params: [id] }) => settings.get(tx, actor, 'team', id!),
        ],
        [
            'PUT',
            /^\/v1\/teams\/([^/]+)\/settings$/,
            async ({ tx, actor, params: [id], body }) => {
                await store.assertTeam(tx, actor, id!);
                if (actor.kind !== 'client' || !(await store.access.isAdmin(tx, id!, actor.userId)))
                    throw new BackendError('forbidden');
                return settings.put(tx, actor, 'team', id!, parseJson(body, settingsDocumentSchema));
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/settings$/,
            ({ tx, actor, params: [id] }) => settings.get(tx, actor, 'space', id!),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/settings$/,
            async ({ tx, actor, params: [id], body }) => {
                const { space } = await store.spaceFor(tx, actor, id!);
                await store.assertTeam(tx, actor, space.teamId);
                if (actor.kind !== 'client' || !(await store.access.isAdmin(tx, space.teamId, actor.userId)))
                    throw new BackendError('forbidden');
                await store.assertSpaceExists(tx, id!);
                return settings.put(tx, actor, 'space', id!, parseJson(body, settingsDocumentSchema));
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/settings\/resolved$/,
            ({ tx, actor, params: [id] }) => settings.resolved(tx, actor, id!),
        ],
        // Before the note routes, which would read `summary` as a note.
        ['GET', /^\/v1\/memory\/summary$/, ({ tx, actor }) => memory.summary(tx, actor)],
        ...memoryRoutes('/v1/spaces/([^/]+)/memory', params => params[0]!),
        ...memoryRoutes('/v1/memory', () => null),
        ['GET', /^\/v1\/teams$/, ({ tx, actor }) => store.teams(tx, actor)],
        [
            'POST',
            /^\/v1\/teams$/,
            async ({ tx, actor, body }) => {
                // An Organization starts with its first administrator; one without could never be managed.
                if (typeof body.adminUserId !== 'string')
                    throw new BackendError('invalid', 'An Organization needs its first administrator');
                const { name, adminUserId } = parseJson(body, createTeamSchema);
                return store.createTeam(tx, actor, name, adminUserId);
            },
        ],
        [
            'GET',
            /^\/v1\/organizations$/,
            async ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const teams = await store.teams(tx, actor);
                const orgs = await Promise.all(teams.map(team => store.browserOrganization(tx, team)));
                orgs.sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)));
                return orgs;
            },
        ],
        [
            'POST',
            /^\/v1\/organizations$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (
                    publicAccounts &&
                    publicAuth &&
                    !publicAccounts.capabilities(publicAuth.config.publicOrigin ?? '').organizationCreation
                )
                    throw new BackendError('not_found');
                const { name } = parseJson(body, createOrganizationSchema);
                return await store.createClientOrganization(tx, actor.userId, name, {
                    requireVerifiedEmail: Boolean(publicAuth),
                    maxOwned: publicAuth ? OWN_ORGANIZATION_LIMIT : undefined,
                });
            },
        ],
        [
            'PATCH',
            /^\/v1\/organizations\/([^/]+)$/,
            async ({ tx, actor, params: [teamId], body }) => {
                const { name } = parseJson(body, createOrganizationSchema);
                return store.renameOrganization(tx, actor, teamId!, name);
            },
        ],
        [
            'DELETE',
            /^\/v1\/organizations\/([^/]+)\/icon$/,
            async ({ tx, actor, params: [teamId] }) => {
                await store.clearOrganizationIcon(tx, actor, teamId!);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/organizations\/([^/]+)\/roles$/,
            ({ tx, actor, params: [teamId] }) => readOrganizationRoles(tx, store, actor, teamId!),
        ],
        [
            'PUT',
            /^\/v1\/organizations\/([^/]+)\/roles$/,
            ({ tx, actor, params: [teamId], body }) =>
                saveOrganizationRoles(tx, store, actor, teamId!, parseJson(body, saveRolesSchema)),
        ],
        [
            'POST',
            /^\/v1\/roles\/import$/,
            ({ tx, actor, body }) => importDeviceRoles(tx, store, actor, parseJson(body, importRolesSchema)),
        ],
        [
            'GET',
            /^\/v1\/organizations\/([^/]+)\/machines$/,
            ({ tx, actor, machines, credentialId, params: [teamId] }) =>
                machines.listOrganization(tx, actor, teamId!, hub.online, credentialId),
        ],
        [
            'GET',
            /^\/v1\/organizations\/([^/]+)\/mcp$/,
            ({ tx, actor, params: [teamId], query }) => {
                const spaceId = query.has('spaceId') ? query.get('spaceId') : undefined;
                if (spaceId !== undefined && !spaceId) throw new BackendError('invalid', 'Space ID is not valid');
                return mcp.listForTeam(tx, actor, teamId!, spaceId ? { spaceId } : undefined);
            },
        ],
        [
            'POST',
            /^\/v1\/organizations\/([^/]+)\/mcp$/,
            async ({ tx, actor, params: [teamId], body }) => {
                await store.assertTeamAdmin(tx, actor, teamId!);
                const input = parseJson(body, createMcpServerSchema);
                return mcp.create(tx, actor, teamId!, input);
            },
        ],
        [
            'PATCH',
            /^\/v1\/organizations\/([^/]+)\/mcp\/([^/]+)$/,
            async ({ tx, actor, params: [teamId, serverId], body }) => {
                await store.assertTeamAdmin(tx, actor, teamId!);
                const patch = parseJson(body, patchMcpServerSchema);
                return mcp.update(tx, actor, teamId!, serverId!, patch);
            },
        ],
        [
            'DELETE',
            /^\/v1\/organizations\/([^/]+)\/mcp\/([^/]+)$/,
            ({ tx, actor, params: [teamId, serverId] }) => mcp.remove(tx, actor, teamId!, serverId!),
        ],
        [
            'PUT',
            /^\/v1\/organizations\/([^/]+)\/mcp\/([^/]+)\/account-preference$/,
            async ({ tx, actor, params: [teamId, serverId], body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                await store.assertTeam(tx, actor, teamId!);
                const { enabled } = parseJson(body, mcpAccountPreferenceSchema);
                return mcp.setAccountPreference(tx, actor, teamId!, serverId!, enabled);
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/mcp$/,
            ({ tx, actor, params: [spaceId], execution }) => mcp.listForSpace(tx, actor, spaceId!, execution),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/mcp\/runtime$/,
            ({ tx, actor, params: [spaceId], execution }) => mcp.runtimeForSpace(tx, actor, spaceId!, execution),
        ],
        [
            'GET',
            /^\/v1\/organizations\/([^/]+)\/resources\/([^/]+)\/([^/]+)\/access$/,
            ({ tx, actor, params: [teamId, resourceType, resourceId] }) =>
                store.resourceAccess.getAccess(tx, actor, teamId!, resourceType!, resourceId!),
        ],
        [
            'PUT',
            /^\/v1\/organizations\/([^/]+)\/resources\/([^/]+)\/([^/]+)\/access$/,
            async ({ tx, actor, params: [teamId, resourceType, resourceId], body }) => {
                await store.assertTeamAdmin(tx, actor, teamId!);
                const input = parseJson(body, resourceAccessInputSchema);
                const access = await store.resourceAccess.setAccess(
                    tx,
                    actor,
                    teamId!,
                    resourceType!,
                    resourceId!,
                    input
                );
                if (resourceType === 'machine') {
                    return new AfterBackendCommit(async () => {
                        await tunnel.sweep();
                        await hub.flush(resourceId!);
                        return access;
                    });
                }
                return access;
            },
        ],
        [
            'DELETE',
            /^\/v1\/organizations\/([^/]+)\/resources\/([^/]+)\/([^/]+)\/access$/,
            async ({ tx, actor, params: [teamId, resourceType, resourceId] }) => {
                await store.resourceAccess.removeAccess(tx, actor, teamId!, resourceType!, resourceId!);
                if (resourceType === 'machine') {
                    return new AfterBackendCommit(async () => {
                        await tunnel.sweep();
                        await hub.flush(resourceId!);
                        return { ok: true };
                    });
                }
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/directory$/,
            async ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const account = await profiles.get(tx, actor.userId);
                let teams = await store.teams(tx, actor);
                let organizations = await Promise.all(teams.map(team => store.browserOrganization(tx, team)));
                if (publicAccounts && !organizations.some(org => org.personal)) {
                    await publicAccounts.personalOrganization(tx, actor.userId);
                    teams = await store.teams(tx, actor);
                    organizations = await Promise.all(teams.map(team => store.browserOrganization(tx, team)));
                }
                organizations.sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)));
                const personalOrg = organizations.find(org => org.personal);
                const spaces = await store.spaces(tx, actor);
                const pendingInvitations = await invitations.mine(tx, actor);
                return {
                    account,
                    ...(personalOrg && { personalOrganizationId: personalOrg.id }),
                    organizations,
                    spaces,
                    ...(pendingInvitations.length > 0 && { pendingInvitations }),
                };
            },
            'write',
        ],
        [
            'GET',
            /^\/v1\/invitations$/,
            ({ tx, actor, query }) => invitations.list(tx, actor, query.get('teamId') ?? ''),
            'write',
        ],
        [
            'POST',
            /^\/v1\/invitations$/,
            async ({ tx, actor, body }) => {
                if (typeof body.teamId === 'string') await store.assertTeamAdmin(tx, actor, body.teamId);
                const input = parseJson(body, issueInvitationSchema);
                const invitation = await invitations.issue(tx, actor, input as BackendInvitationInput);
                if (!publicAccounts || !publicAuth?.config.publicOrigin || !invitation.inviteeEmail) return invitation;
                const locale = actor.kind === 'client' ? await store.preferredLocale(tx, actor.userId) : undefined;
                const deliver = await publicAccounts.prepareInvitationDelivery(
                    tx,
                    publicAuth.config.publicOrigin,
                    invitation,
                    locale
                );
                return new AfterBackendCommit(deliver);
            },
        ],
        [
            'POST',
            /^\/v1\/invitations\/revoke$/,
            async ({ tx, actor, body }) => {
                const { teamId, id } = parseJson(body, revokeInvitationSchema);
                await invitations.revoke(tx, actor, teamId, id);
                return { ok: true };
            },
        ],
        ['GET', /^\/v1\/invitations\/mine$/, ({ tx, actor }) => invitations.mine(tx, actor), 'write'],
        [
            'POST',
            /^\/v1\/invitations\/([^/]+)\/accept$/,
            ({ tx, actor, params: [id], body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                parseJson(body, emptyBodySchema);
                return invitations.acceptById(tx, actor.userId, id!);
            },
        ],
        [
            'POST',
            /^\/v1\/invitations\/([^/]+)\/decline$/,
            ({ tx, actor, params: [id], body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                parseJson(body, emptyBodySchema);
                return invitations.declineById(tx, actor.userId, id!);
            },
        ],
        ['GET', /^\/v1\/members$/, ({ tx, actor, query }) => profiles.members(tx, actor, query.get('teamId') ?? '')],
        [
            'POST',
            /^\/v1\/members$/,
            async ({ tx, actor, body }) => {
                if (typeof body.teamId === 'string') await store.assertTeamAdmin(tx, actor, body.teamId);
                const { teamId, userId, membership } = parseJson(body, setMemberSchema);
                await store.setMembership(tx, actor, teamId, userId, membership);
                return new AfterBackendCommit(async () => {
                    await tunnel.sweep();
                    return { ok: true };
                });
            },
        ],
        [
            'GET',
            /^\/v1\/memberships$/,
            ({ tx, actor, query }) => store.memberships(tx, actor, query.get('teamId') ?? ''),
        ],
        [
            'POST',
            /^\/v1\/memberships$/,
            async ({ tx, actor, body }) => {
                if (typeof body.teamId === 'string') await store.assertTeamAdmin(tx, actor, body.teamId);
                const parsed = parseJson(body, setMembershipSchema);
                await store.setMembership(
                    tx,
                    actor,
                    parsed.teamId,
                    parsed.userId,
                    parsed.role === null
                        ? null
                        : {
                              role: parsed.role,
                              ...(parsed.spaceAccess !== undefined && { spaceAccess: parsed.spaceAccess }),
                              ...(parsed.spaceIds !== undefined && { spaceIds: parsed.spaceIds }),
                          }
                );
                return new AfterBackendCommit(async () => {
                    await tunnel.sweep();
                    return { ok: true };
                });
            },
        ],
        [
            'GET',
            /^\/v1\/audit$/,
            ({ tx, actor, query }) =>
                store.auditEvents(tx, actor, {
                    teamId: query.get('teamId'),
                    after: query.get('after'),
                    limit: query.get('limit'),
                }),
        ],
        ['GET', /^\/v1\/spaces$/, ({ tx, actor }) => store.spaces(tx, actor)],
        [
            'PUT',
            /^\/v1\/space-order$/,
            ({ tx, actor, body }) => store.saveSpaceOrder(tx, actor, parseJson(body, spaceOrderSchema)),
        ],
        [
            'POST',
            /^\/v1\/spaces$/,
            async ({ tx, actor, body }) => {
                const { teamId, name, personal } = parseJson(body, createSpaceSchema);
                return store.createSpace(tx, actor, teamId, name ?? 'Personal', {
                    ...(personal && { personal: true }),
                });
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/transfer$/,
            ({ tx, actor, body }) => {
                const { teamId, name, sourceBackendId, sourceSpaceId } = parseJson(body, transferSpaceSchema);
                return store.createSpace(tx, actor, teamId, name, {
                    transferSource: { backendId: sourceBackendId, spaceId: sourceSpaceId },
                });
            },
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)$/, ({ tx, actor, params: [space] }) => store.space(tx, actor, space!)],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)$/,
            async ({ tx, actor, params: [spaceId], body }) => {
                const input = parseJson(body, patchSpaceSchema);
                const current = await store.space(tx, actor, spaceId!);
                const changes: Record<string, unknown> = {};
                if (input.name !== undefined) changes.name = input.name;
                if (input.teamId !== undefined) changes.targetTeamId = input.teamId;
                return store.updateSpace(tx, actor, current.teamId, spaceId!, changes);
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)$/,
            async ({ tx, actor, params: [spaceId] }) =>
                new AfterBackendCommit(await store.deleteSpace(tx, actor, spaceId!)),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/icon$/,
            async ({ tx, actor, params: [spaceId] }) => {
                await store.clearSpaceIcon(tx, actor, spaceId!);
                return { ok: true };
            },
        ],
    ];
}
