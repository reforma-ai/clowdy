import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { mcpServerInputSchema } from '@clowdy/protocol';
import { z } from 'zod';

import { getRunOwner, LOCAL_OWNER_ACTOR, memberActor } from '../actor';
import { findPendingMcpAuth } from '../db/items';
import { appendItem, updateItem } from '../domain/items';
import { until } from '../domain/workspaces';
import { conflict, invalid, notFound } from '../errors';
import { hasStaticAuthorizationHeader } from '../mcp/oauth';
import { defineTool } from './tool-kit';

import type { McpServerAuthStatus, McpServerEntry, Run } from '@clowdy/protocol';
import type { McpService } from '../mcp/service';
import type { Store } from '../store';
import type { ToolDeps } from './tool-kit';

const AUTH_STATUS_WAIT_MS = 3000;

const SIGN_IN_CARD_GUIDANCE =
    'A Sign in card is now shown in this chat. Tell the user to click Sign in on the card; once sign-in finishes, Clowdy will automatically continue this chat with the MCP server connected';

function hasStaticAuth(entry: McpServerEntry): boolean {
    return (
        hasStaticAuthorizationHeader(entry.headers) ||
        Boolean(
            entry.shared?.hasBearerToken ||
                entry.shared?.headerNames?.some(name => name.toLowerCase() === 'authorization')
        )
    );
}

function emitMcpAuthCard(
    store: Store,
    runId: string,
    input: {
        server: McpServerEntry;
        scope: 'space' | 'global';
        projectId?: string;
        spaceName?: string;
        machine: string;
        detail?: string;
    }
): string {
    return store.tx(() => {
        const existing = findPendingMcpAuth(store.db, runId, input.server.id, input.projectId);
        if (existing?.body.kind === 'mcp_auth') {
            const nextBody = {
                kind: 'mcp_auth' as const,
                authId: existing.body.authId,
                serverId: input.server.id,
                serverName: input.server.name,
                ...(input.server.url && { url: input.server.url }),
                scope: input.scope,
                ...(input.projectId && { projectId: input.projectId }),
                ...(input.spaceName && { spaceName: input.spaceName }),
                machine: input.machine,
                state: 'pending' as const,
                ...(input.detail && { detail: input.detail }),
            };
            if (!isDeepStrictEqual(existing.body, nextBody)) {
                updateItem(store, runId, existing.seq, nextBody);
            }
            return existing.body.authId;
        }

        const authId = `mcp_${randomUUID()}`;
        appendItem(store, runId, {
            kind: 'mcp_auth',
            authId,
            serverId: input.server.id,
            serverName: input.server.name,
            ...(input.server.url && { url: input.server.url }),
            scope: input.scope,
            ...(input.projectId && { projectId: input.projectId }),
            ...(input.spaceName && { spaceName: input.spaceName }),
            machine: input.machine,
            state: 'pending',
            ...(input.detail && { detail: input.detail }),
        });
        return authId;
    });
}

/** Matches `McpService.serversForProject` merge precedence within a Space catalog (highest wins). */
function spaceEntryPrecedence(server: McpServerEntry): number {
    if (!server.shared && !server.sourceFile) return 4;
    if (server.sourceFile) return 3;
    if (server.shared?.level === 'space') return 2;
    return 1;
}

export function mcpRegisterTool({ store, runs }: ToolDeps, mcp: McpService, run: Run) {
    return defineTool(
        'mcp_register',
        'Registers a known MCP server in Clowdy Settings on this chat’s execution machine, with the user’s approval. Use Space scope for this Space or Global scope for all Spaces on this machine. Give an HTTP(S) URL or a stdio executable with separate arguments. Set replace only when the user requested replacement. When an HTTP server requires OAuth, Clowdy automatically shows an in-chat Sign in card and continues the chat once authorized.',
        z.strictObject({
            name: z.string(),
            scope: z.enum(['space', 'global']),
            url: z.string().optional(),
            command: z.string().optional(),
            args: z.array(z.string()).optional(),
            replace: z.boolean().optional(),
        }),
        async ({ name, scope, url, command, args, replace }, signal) => {
            if ((url === undefined) === (command === undefined) || (url !== undefined && args !== undefined)) {
                throw invalid('Provide either an HTTP URL or a stdio command with optional arguments');
            }
            const server = mcpServerInputSchema.parse(
                url === undefined ? { name, transport: 'stdio', command, args } : { name, transport: 'http', url }
            );
            if (server.url) {
                const endpoint = new URL(server.url);
                if (endpoint.username || endpoint.password) throw invalid('Enter a URL without embedded credentials');
            }

            const project = runs.projectOf(run);
            const projectId = scope === 'space' ? project.id : undefined;
            const machine = hostname();
            const target = { machine, scope, ...(projectId && { space: project.name }) };
            const summarize = (
                status: 'existing' | 'added' | 'replaced',
                entry: McpServerEntry,
                auth?: McpServerAuthStatus,
                detail?: string
            ) => {
                const showSignInCard =
                    entry.enabled && entry.transport === 'http' && !hasStaticAuth(entry) && auth === 'unauthorized';
                const authId = showSignInCard
                    ? emitMcpAuthCard(store, run.id, {
                          server: entry,
                          scope,
                          projectId,
                          spaceName: projectId ? project.name : undefined,
                          machine,
                          detail,
                      })
                    : undefined;
                return {
                    status,
                    ...target,
                    server: { id: entry.id, name: entry.name, transport: entry.transport, enabled: entry.enabled },
                    ...(auth && { auth }),
                    ...(authId && { signInCard: true, authId }),
                    settings: 'Settings → MCPs',
                    ...(authId
                        ? { signIn: SIGN_IN_CARD_GUIDANCE }
                        : entry.enabled &&
                          entry.transport === 'http' &&
                          !hasStaticAuth(entry) &&
                          (!auth || auth === 'checking' || auth === 'error') && {
                              signIn: 'Use mcp_sign_in or ask the user to check this server in Settings → MCPs and sign in if prompted',
                          }),
                    session: !entry.enabled
                        ? 'Enable this server in Settings → MCPs, then send a message or start a new supported agent session'
                        : authId
                          ? 'Once the user signs in on the card, Clowdy will automatically start a follow-up turn with this server connected'
                          : status === 'existing'
                            ? 'If the tools are missing, the next turn in this chat (or a new session) will load them'
                            : 'The next turn in this chat (or a new supported agent session) will load the tools from this server',
                };
            };

            const before = mcp.registrationTarget(projectId, server);
            if (before.identical && before.existing) return summarize('existing', before.existing, before.auth);
            if (before.existing && !replace) {
                throw conflict(
                    `An MCP server named "${server.name}" already exists in this scope. Set replace only if the user requested replacement`
                );
            }

            const title = before.existing ? 'Replace MCP server' : 'Add MCP server';
            const detail = [
                `Server: ${server.name}`,
                `Machine: ${machine}`,
                `Scope: ${projectId ? `Space (${JSON.stringify(project.name)})` : 'Global'}`,
                ...(server.url
                    ? [`URL: ${JSON.stringify(server.url)}`]
                    : [`Command: ${JSON.stringify([server.command, ...(server.args ?? [])])}`]),
                ...(before.existing
                    ? ['Replaces the current configuration, including any headers or environment variables']
                    : []),
            ].join('\n');
            const decision = await runs.askApproval(
                run.id,
                {
                    key: `mcp_register:${projectId ?? 'global'}:${server.name.toLowerCase()}`,
                    title,
                    subject: { kind: 'tool_use', tool: title, detail, icon: 'mcp' },
                    decisions: ['allow_once', 'reject'],
                },
                signal
            );
            if (signal.aborted || decision !== 'allow_once') {
                return { status: decision === 'reject' ? 'denied' : 'cancelled', ...target };
            }

            // Another chat or Settings may have changed the entry while this approval was open.
            runs.projectOf(run);
            const after = mcp.registrationTarget(projectId, server);
            if (after.identical && after.existing) return summarize('existing', after.existing, after.auth);
            if (!isDeepStrictEqual(before.existing, after.existing)) {
                throw conflict(
                    `MCP server "${server.name}" changed while awaiting approval. Review the current configuration before retrying`
                );
            }
            const entry = mcp.upsert(projectId, { ...server, id: before.existing?.id });
            let auth = entry.enabled ? entry.auth?.status : undefined;
            let authDetail = entry.enabled ? entry.auth?.detail : undefined;
            if (auth === 'checking') {
                // Join the Settings probe briefly so a slow OAuth server can't hold the chat open.
                const deadline = AbortSignal.any([signal, AbortSignal.timeout(AUTH_STATUS_WAIT_MS)]);
                const probed = await until(
                    mcp.probe({ id: entry.id, projectId }, projectId ? project : undefined),
                    deadline
                ).catch(() => undefined);
                if (probed) {
                    auth = probed.auth.status;
                    authDetail = probed.auth.detail;
                } else {
                    auth = deadline.aborted ? 'checking' : 'error';
                }
            }
            return summarize(before.existing ? 'replaced' : 'added', entry, auth, authDetail);
        }
    );
}

export function mcpSignInTool({ store, runs }: ToolDeps, mcp: McpService, run: Run) {
    return defineTool(
        'mcp_sign_in',
        'Shows an in-chat OAuth Sign in card for a configured HTTP MCP server (Space, Global, repository, or organization-shared) so the user can authorize it directly from this chat. Once sign-in finishes, Clowdy automatically continues the chat with the server connected.',
        z.strictObject({
            name: z.string().trim().min(1).describe('Name or ID of the configured MCP server'),
            scope: z
                .enum(['space', 'global'])
                .optional()
                .describe('Optional scope when the same server name exists in both Space and Global'),
        }),
        async ({ name, scope }, signal) => {
            const project = runs.projectOf(run);
            const owner = getRunOwner(store.db, run.id);
            const actor = owner ? memberActor(owner.backendId, owner.userId, new Set([project.id])) : LOCAL_OWNER_ACTOR;
            const lookup = name.toLowerCase();
            const findIn = (servers: readonly McpServerEntry[]) => {
                const byId = servers.find(server => server.id === name);
                if (byId) return byId;
                const byName = servers.filter(server => server.name.toLowerCase() === lookup);
                if (byName.length <= 1) return byName[0];
                return byName.reduce((best, candidate) =>
                    spaceEntryPrecedence(candidate) > spaceEntryPrecedence(best) ? candidate : best
                );
            };

            let entry: McpServerEntry | undefined;
            let resolvedScope: 'space' | 'global' = 'space';
            if (scope !== 'global') {
                const spaceCatalog = await mcp.catalog(project, actor);
                entry = findIn(spaceCatalog.servers);
                if (entry) resolvedScope = 'space';
            }
            if (!entry && scope !== 'space' && actor.owner) {
                const globalCatalog = await mcp.catalog(undefined, actor);
                entry = findIn(globalCatalog.servers);
                if (entry) resolvedScope = 'global';
            }
            if (!entry) {
                throw notFound('MCP server', name);
            }

            const projectId = resolvedScope === 'space' ? project.id : undefined;
            const machine = hostname();
            const target = {
                machine,
                scope: resolvedScope,
                ...(projectId && { space: project.name }),
                server: { id: entry.id, name: entry.name, transport: entry.transport, enabled: entry.enabled },
            };

            if (!entry.enabled || entry.shared?.accountEnabled === false) {
                return {
                    status: 'disabled',
                    ...target,
                    settings: 'Settings → MCPs',
                    detail: 'Enable this MCP server in Settings → MCPs before signing in',
                };
            }
            if (entry.transport !== 'http' || !entry.url || hasStaticAuth(entry)) {
                return {
                    status: 'not_oauth',
                    ...target,
                    detail: 'This MCP server does not use OAuth sign-in',
                };
            }

            const deadline = AbortSignal.any([signal, AbortSignal.timeout(AUTH_STATUS_WAIT_MS)]);
            const probed = await until(
                mcp.probe({ id: entry.id, projectId }, projectId ? project : undefined, actor),
                deadline
            ).catch(() => undefined);
            const auth = probed?.auth ?? entry.auth;

            if (auth?.status === 'authorized') {
                return {
                    status: 'already_authorized',
                    ...target,
                    auth: auth.status,
                    detail: 'This MCP server is already signed in',
                };
            }
            if (auth?.status === 'none') {
                return {
                    status: 'no_auth_required',
                    ...target,
                    auth: auth.status,
                    detail: 'This MCP server does not require authentication',
                };
            }

            const authId = emitMcpAuthCard(store, run.id, {
                server: entry,
                scope: resolvedScope,
                projectId,
                spaceName: projectId ? project.name : undefined,
                machine,
                detail: auth?.detail,
            });
            return {
                status: 'sign_in_requested',
                ...target,
                ...(auth && { auth: auth.status }),
                ...(auth?.detail && { detail: auth.detail }),
                signInCard: true,
                authId,
                signIn: SIGN_IN_CARD_GUIDANCE,
            };
        }
    );
}
