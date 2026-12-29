import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonAgentsState, daemonCommand, useTargetTransport } from '../../../stores/daemonScope';
import { listOrganizationMcpServers } from '../../backends/backendActions';
import { backends as defaultBackends } from '../../backends/backendsStore';

import type {
    BackendMcpServer,
    McpCatalog,
    McpProviderConfig,
    McpServerEntry,
    McpServerInput,
    Project,
} from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

export type McpState =
    | { status: 'loading' }
    | { status: 'failed'; message: string }
    | { status: 'ready'; catalog: McpCatalog };

const loading: McpState = { status: 'loading' };

/** Fetch each scope independently so a failing project does not hide the other scopes. */
export function useMcp(projects: readonly Project[]) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [result, setResult] = useState<{ key: string; transport?: Transport; scopes: Record<string, McpState> }>({
        key: '',
        scopes: {},
    });
    const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
    const [authPending, setAuthPending] = useState<ReadonlySet<string>>(new Set());
    const [attempt, setAttempt] = useState(0);
    // Folder changes and provider enable/install changes affect the catalog even when IDs stay the same.
    const projectKey = JSON.stringify(projects.map(project => [project.id, project.folders]));
    const agentKey = daemonAgentsState(root, transport)
        .agents.map(agent => `${agent.id}:${agent.enabled}:${agent.status}`)
        .join(',');
    const key = JSON.stringify([projectKey, agentKey, root.mcpRevision, attempt]);

    useEffect(() => {
        let current = true;
        const ids: string[] = JSON.parse(projectKey).map((project: [string]) => project[0]);
        setResult({ key, transport, scopes: {} });
        for (const id of ['', ...ids]) {
            transport.getMcp(id || undefined).then(
                catalog => {
                    if (current)
                        setResult(previous => ({
                            ...previous,
                            scopes: { ...previous.scopes, [id]: { status: 'ready', catalog } },
                        }));
                },
                error => {
                    if (current)
                        setResult(previous => ({
                            ...previous,
                            scopes: {
                                ...previous.scopes,
                                [id]: {
                                    status: 'failed',
                                    message: error instanceof Error ? error.message : String(error),
                                },
                            },
                        }));
                }
            );
        }
        return () => {
            current = false;
        };
    }, [transport, key, projectKey]);

    const reload = useCallback(() => setAttempt(count => count + 1), []);

    const upsert = useCallback(
        async (projectId: string | undefined, server: McpServerInput) => {
            const commandResult = await daemonCommand(root, transport, { type: 'mcp.upsert', projectId, server });
            if (!commandResult.ok) throw new Error(displayError(commandResult.error));
            reload();
        },
        [root, transport, reload]
    );

    const toggle = useCallback(
        async (id: string, projectId: string | undefined, enabled: boolean) => {
            setPending(ids => new Set(ids).add(id));
            try {
                const commandResult = await daemonCommand(root, transport, {
                    type: 'mcp.setEnabled',
                    id,
                    projectId,
                    enabled,
                });
                if (!commandResult.ok) toast.error({ message: displayError(commandResult.error) });
            } catch (error) {
                toast.error({ message: error instanceof Error ? error.message : String(error) });
            } finally {
                setPending(ids => {
                    const rest = new Set(ids);
                    rest.delete(id);
                    return rest;
                });
                reload();
            }
        },
        [root, transport, reload]
    );

    const remove = useCallback(
        async (id: string, projectId: string | undefined) => {
            setPending(ids => new Set(ids).add(id));
            try {
                const commandResult = await daemonCommand(root, transport, { type: 'mcp.remove', id, projectId });
                if (!commandResult.ok) toast.error({ message: displayError(commandResult.error) });
            } catch (error) {
                toast.error({ message: error instanceof Error ? error.message : String(error) });
            } finally {
                setPending(ids => {
                    const rest = new Set(ids);
                    rest.delete(id);
                    return rest;
                });
                reload();
            }
        },
        [root, transport, reload]
    );

    const withAuthPending = useCallback(
        async (id: string, task: () => Promise<void>) => {
            setAuthPending(ids => new Set(ids).add(id));
            try {
                await task();
            } finally {
                setAuthPending(ids => {
                    const rest = new Set(ids);
                    rest.delete(id);
                    return rest;
                });
                reload();
            }
        },
        [reload]
    );

    const probe = useCallback(
        (server: McpServerEntry, projectId: string | undefined) =>
            withAuthPending(server.id, async () => {
                try {
                    await transport.probeMcp({ id: server.id, projectId });
                } catch (error) {
                    toast.error({ message: error instanceof Error ? error.message : String(error) });
                }
            }),
        [transport, withAuthPending]
    );

    const signIn = useCallback(
        (server: McpServerEntry, projectId: string | undefined) =>
            withAuthPending(server.id, async () => {
                const oauthBridge = window.desktop?.mcpOAuth;
                if (!oauthBridge) {
                    toast.error({ message: m.desktop_settings_mcp_oauth_unavailable() });
                    return;
                }
                let sessionId: string | undefined;
                let completed = false;
                try {
                    const begun = await oauthBridge.begin();
                    sessionId = begun.sessionId;
                    const started = await transport.startMcpOAuth({
                        id: server.id,
                        projectId,
                        redirectUri: begun.redirectUri,
                    });
                    const callback = await oauthBridge.complete({
                        sessionId,
                        authorizeUrl: started.authorizeUrl,
                        state: started.state,
                    });
                    completed = true;
                    await transport.finishMcpOAuth(callback);
                } catch (error) {
                    if (sessionId && !completed) {
                        void oauthBridge.cancel(sessionId).catch(() => undefined);
                    }
                    toast.error({
                        message:
                            error instanceof Error
                                ? error.message
                                : m.desktop_settings_mcp_oauth_failed({ name: server.name }),
                    });
                }
            }),
        [transport, withAuthPending]
    );

    const signOut = useCallback(
        (server: McpServerEntry, projectId: string | undefined) =>
            withAuthPending(server.id, async () => {
                try {
                    await transport.signOutMcp({ id: server.id, projectId });
                } catch (error) {
                    toast.error({ message: error instanceof Error ? error.message : String(error) });
                }
            }),
        [transport, withAuthPending]
    );

    const ensureProviderConfig = useCallback(
        async (config: McpProviderConfig, projectId: string | undefined) => {
            if (config.exists) return config.path;
            const created = await transport.createMcpProviderConfig({
                providerId: config.providerId,
                projectId,
                folderId: config.folderId,
            });
            reload();
            return created.path;
        },
        [transport, reload]
    );

    const scopes = result.key === key && result.transport === transport ? result.scopes : {};
    return {
        scope: (id: string) => scopes[id] ?? loading,
        pending,
        authPending,
        reload,
        upsert,
        toggle,
        remove,
        probe,
        signIn,
        signOut,
        ensureProviderConfig,
    };
}

/** A catalog belongs to one account and organization, never to a previous selection's response. */
export function useOrganizationMcp(teamId: string | undefined, backendId: string | undefined) {
    const root = useRootStore();
    const backends = root.backends ?? defaultBackends;
    const connection = backendId ? backends.connectionOfBackend(backendId) : undefined;
    const [attempt, setAttempt] = useState(0);
    const key = JSON.stringify([connection?.id, connection?.backendId, connection?.user?.id, teamId]);
    const [result, setResult] = useState<{
        key: string;
        servers?: BackendMcpServer[];
        error?: string;
    }>();
    useEffect(() => {
        let current = true;
        if (teamId && !connection) setResult({ key, error: m.org_mcp_load_failed() });
        if (connection && teamId) {
            listOrganizationMcpServers(backends, connection, teamId).then(
                servers => current && setResult({ key, servers }),
                error => current && setResult({ key, error: error instanceof Error ? error.message : String(error) })
            );
        }
        return () => {
            current = false;
        };
    }, [backends, connection, teamId, key, attempt]);
    return {
        backends,
        connection,
        servers: result?.key === key ? result.servers : undefined,
        error: result?.key === key ? result.error : undefined,
        reload: () => setAttempt(value => value + 1),
    };
}
