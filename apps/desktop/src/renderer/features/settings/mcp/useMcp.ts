import { toast } from '@clowdy/components/Toast';
import { useCallback, useEffect, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';

import type { McpCatalog, McpProviderConfig, McpServerInput, Project } from '@clowdy/protocol';

export type McpState =
    | { status: 'loading' }
    | { status: 'failed'; message: string }
    | { status: 'ready'; catalog: McpCatalog };

const loading: McpState = { status: 'loading' };

/** Fetch each scope independently so a failing project does not hide the other scopes. */
export function useMcp(projects: readonly Project[]) {
    const root = useRootStore();
    const [result, setResult] = useState<{ key: string; scopes: Record<string, McpState> }>({ key: '', scopes: {} });
    const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
    const [attempt, setAttempt] = useState(0);
    // Folder changes and provider enable/install changes affect the catalog even when IDs stay the same.
    const projectKey = JSON.stringify(projects.map(project => [project.id, project.folders]));
    const agentKey = root.agents.map(agent => `${agent.id}:${agent.enabled}:${agent.status}`).join(',');
    const key = JSON.stringify([projectKey, agentKey, root.mcpRevision, attempt]);

    useEffect(() => {
        let current = true;
        const ids: string[] = JSON.parse(projectKey).map((project: [string]) => project[0]);
        setResult({ key, scopes: {} });
        for (const id of ['', ...ids]) {
            root.transport.getMcp(id || undefined).then(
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
    }, [root, key, projectKey]);

    const reload = useCallback(() => setAttempt(count => count + 1), []);

    const upsert = useCallback(
        async (projectId: string | undefined, server: McpServerInput) => {
            const commandResult = await root.command({ type: 'mcp.upsert', projectId, server });
            if (!commandResult.ok) throw new Error(displayError(commandResult.error));
            reload();
        },
        [root, reload]
    );

    const toggle = useCallback(
        async (id: string, projectId: string | undefined, enabled: boolean) => {
            setPending(ids => new Set(ids).add(id));
            try {
                const commandResult = await root.command({ type: 'mcp.setEnabled', id, projectId, enabled });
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
        [root, reload]
    );

    const remove = useCallback(
        async (id: string, projectId: string | undefined) => {
            setPending(ids => new Set(ids).add(id));
            try {
                const commandResult = await root.command({ type: 'mcp.remove', id, projectId });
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
        [root, reload]
    );

    const ensureProviderConfig = useCallback(
        async (config: McpProviderConfig, projectId: string | undefined) => {
            if (config.exists) return config.path;
            const created = await root.transport.createMcpProviderConfig({
                providerId: config.providerId,
                projectId,
                folderId: config.folderId,
            });
            reload();
            return created.path;
        },
        [root, reload]
    );

    const scopes = result.key === key ? result.scopes : {};
    return {
        scope: (id: string) => scopes[id] ?? loading,
        pending,
        reload,
        upsert,
        toggle,
        remove,
        ensureProviderConfig,
    };
}
