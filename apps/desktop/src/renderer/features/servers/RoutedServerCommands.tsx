import { GridList } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useState } from 'react';

import { ServerGridItem } from './ServerRow';
import { ServersStore } from './serversStore';

import type { ServerInfo } from '@clowdy/protocol';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { ServerActions } from './useServers';

const PREVIEW = 'Remote preview requires an authenticated managed preview connection';

/** Reuses the native server rows and polling store, with a separate canonical session transport */
export const RoutedServerCommands = observer(function RoutedServerCommands({
    workspace,
}: {
    workspace: ChatWorkspaceScope;
}) {
    const [error, setError] = useState<string>();
    const state = useMemo(() => {
        const { target } = workspace;
        if (!target.bindingChatId || !target.operations?.includes('chat-server-list')) return undefined;
        const remote = target.transport.chatServers?.(target.spaceId, target.chatId, {
            projectId: target.projectId,
            chatId: target.bindingChatId,
            folderId: target.place.folder.id,
            workspaceId: target.place.workspace?.id ?? null,
        });
        if (!remote) return undefined;
        const guard =
            <A extends unknown[], R>(operation: string, action: (...args: A) => Promise<R>) =>
            async (...args: A): Promise<R> => {
                if (!workspace.isAvailable() || !target.operations?.includes(operation))
                    throw new Error('Workspace operation unavailable');
                const result = await action(...args);
                if (!workspace.isAvailable()) throw new Error('Workspace changed; refresh before continuing');
                return result;
            };
        const store = new ServersStore(
            {
                listServers: guard('chat-server-list', remote.listServers),
                startServer: guard('chat-server-start', remote.startServer),
                stopServer: guard('chat-server-stop', remote.stopServer),
            },
            () => false
        );
        const key = {
            projectId: target.projectId,
            folderId: target.place.folder.id,
            ...(target.place.workspace && { workspaceId: target.place.workspace.id }),
        };
        return { store, key, servers: store.of(key) };
    }, [workspace]);
    useEffect(() => setError(undefined), [workspace]);
    useEffect(() => state?.store.observe(state.key), [state]);
    const output = async (server: ServerInfo) => {
        if (!workspace.isAvailable() || !state || !server.terminalId) throw new Error('Server output unavailable');
        const { key } = state;
        await workspace.terminals.reload(key.projectId);
        if (!workspace.isAvailable()) throw new Error('Workspace changed');
        const session = workspace.terminals
            .sessionsOf(key.projectId, key.folderId, key.workspaceId)
            .find(session => session.id === server.terminalId);
        if (!session) throw new Error('Server terminal is no longer available in this worktree');
        workspace.terminals.select(session);
    };
    const run = async (action: () => Promise<unknown>) => {
        setError(undefined);
        try {
            await action();
            return { ok: true as const };
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Server operation failed';
            if (workspace.isAvailable()) setError(message);
            return { ok: false as const, message };
        }
    };
    if (!state)
        return (
            <Text variant="xs" color="secondary">
                This machine has not enabled chat server access
            </Text>
        );
    const actions: ServerActions = {
        start: server =>
            run(async () => {
                const started = await state.store.start(state.key, server.name);
                if (started.terminalId) await output(started);
            }),
        stop: server => run(() => state.store.stop(state.key, server.name)),
        showOutput: server => run(() => output(server)),
        open: async () => ({ ok: false, message: PREVIEW }),
        whyNotOpen: () => PREVIEW,
        addServer: async () => ({ ok: false, message: 'Edit launch files in Files' }),
    };
    return (
        <>
            <Text variant="xs" color="secondary">
                {PREVIEW}
            </Text>
            <GridList aria-label="Commands" size="sm" keyboardNavigationBehavior="tab">
                {state.servers.rows
                    .filter(row => row.server.kind === 'server')
                    .map(row => (
                        <ServerGridItem
                            key={row.key}
                            row={{
                                ...row,
                                canOpen: false,
                                canStart: row.canStart && !!workspace.target.operations?.includes('chat-server-start'),
                                canStop: row.canStop && !!workspace.target.operations?.includes('chat-server-stop'),
                            }}
                            actions={actions}
                            handlers={{
                                start: row => {
                                    void actions.start(row.server);
                                },
                                stop: row => {
                                    void actions.stop(row.server);
                                },
                                output: row => {
                                    void actions.showOutput(row.server);
                                },
                                open: () => {},
                            }}
                            folder={workspace.target.place.workspace?.path ?? workspace.target.place.folder.path}
                            compact
                        />
                    ))}
            </GridList>
            {!state.servers.settled && (
                <Text variant="xs" color="secondary">
                    Loading commands
                </Text>
            )}
            {state.servers.isEmpty && (
                <Text variant="xs" color="secondary">
                    No commands configured in this worktree
                </Text>
            )}
            {state.servers.error && (
                <Text role="alert" variant="xs">
                    {state.servers.error}
                </Text>
            )}
            {error && (
                <Text role="alert" variant="xs">
                    {error}
                </Text>
            )}
        </>
    );
});
