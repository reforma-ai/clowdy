import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { mcpServerInputSchema } from '@clowdy/protocol';
import { z } from 'zod';

import { until } from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { defineTool } from './tool-kit';

import type { McpServerAuthStatus, McpServerEntry, Run } from '@clowdy/protocol';
import type { McpService } from '../mcp/service';
import type { ToolDeps } from './tool-kit';

const AUTH_STATUS_WAIT_MS = 3000;

export function mcpRegisterTool({ runs }: ToolDeps, mcp: McpService, run: Run) {
    return defineTool(
        'mcp_register',
        'Registers a known MCP server in Clowdy Settings on this chat’s execution machine, with the user’s approval. Use Space scope for this Space or Global scope for all Spaces on this machine. Give an HTTP(S) URL or a stdio executable with separate arguments. Set replace only when the user requested replacement. Ask the user to complete any sign-in in Settings → MCPs.',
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
                auth?: McpServerAuthStatus
            ) => {
                return {
                    status,
                    ...target,
                    server: { id: entry.id, name: entry.name, transport: entry.transport, enabled: entry.enabled },
                    ...(auth && { auth }),
                    settings: 'Settings → MCPs',
                    ...(auth === 'unauthorized' && {
                        signIn: 'Ask the user to select this machine and scope in Settings → MCPs and choose Sign in',
                    }),
                    ...(entry.enabled &&
                        entry.transport === 'http' &&
                        (!auth || auth === 'checking' || auth === 'error') && {
                            signIn: 'Ask the user to check this server in Settings → MCPs and sign in if prompted',
                        }),
                    session: !entry.enabled
                        ? 'Enable this server in Settings → MCPs, then reconnect or start a new supported agent session'
                        : status === 'existing'
                          ? 'If the tools are missing after any required sign-in, reconnect or start a new supported agent session'
                          : 'Reconnect or start a new supported agent session after any required sign-in to load the tools',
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
            if (auth === 'checking') {
                // Join the Settings probe briefly so a slow OAuth server can't hold the chat open.
                const deadline = AbortSignal.any([signal, AbortSignal.timeout(AUTH_STATUS_WAIT_MS)]);
                auth = await until(mcp.probe({ id: entry.id, projectId }, projectId ? project : undefined), deadline)
                    .then(result => result.auth.status)
                    .catch(() => (deadline.aborted ? 'checking' : 'error'));
            }
            return summarize(before.existing ? 'replaced' : 'added', entry, auth);
        }
    );
}
