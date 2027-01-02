import {
    type AutomationCaller,
    allowsAutomationCommand,
    allowsAutomationOperation,
    turnScopeTrees,
} from '@clowdy/protocol';

import { type ActorContext, assertProjectAccess } from '../../actor';
import { listChats } from '../../db/chats';
import { chatsOfWorkspace } from '../../db/workspaces';
import { requireChat } from '../../domain/chats';
import { CommandError, notFound } from '../../errors';

import type { BackendWorkspaceRoute } from '@clowdy/protocol';
import type { Store } from '../../store';

const refused = (message: string) => new CommandError('unauthorized', message);

/**
 * The device's own check of a request made as the Automations account, whatever the backend let through. `actor` is the account with the one
 * Space the connection reaches, so the rule of every chat (its exact owner, in a project the actor sees) already leaves out ordinary chats and
 * the account's chats of other Spaces. This adds what an account of a person may do and somebody in such a chat may not.
 * Answers the target to serve, which may be narrower than the one asked for.
 */
export function guardAutomationRequest(
    store: Store,
    caller: AutomationCaller,
    actor: ActorContext,
    route: BackendWorkspaceRoute,
    body: unknown
): string {
    if (route.transport === 'websocket' || !allowsAutomationOperation(caller, route.operation))
        throw refused('Automation chats do not give access to this');
    if (
        route.operation === 'workspace-command' &&
        (typeof body !== 'string' || !allowsAutomationCommand(caller, JSON.parse(body)))
    )
        throw refused('Automation chats do not take this command');

    const url = new URL(route.target, 'http://127.0.0.1');
    const projectId = /^\/v1\/projects\/([^/]+)\//.exec(url.pathname)?.[1];
    if (projectId) assertProjectAccess(actor, projectId);
    if (caller === 'cloud' || !projectId || (route.operation !== 'git-changes' && route.operation !== 'git-file'))
        return route.target;

    assertChangesOfChat(store, actor, projectId, url.searchParams);
    // Against any commit of the caller's choice, a file the chat never touched would count as changed.
    url.searchParams.delete('from');
    return `${url.pathname}${url.search}`;
}

/**
 * Changes are read only where an automation chat made them: in a worktree that holds such chats and no other, or, for a chat that works in a
 * folder people share, as what its latest turn changed. What else changed in a shared folder is somebody else's work.
 */
function assertChangesOfChat(store: Store, actor: ActorContext, projectId: string, query: URLSearchParams): void {
    const workspaceId = query.get('workspaceId');
    const scope = query.get('scope') ?? 'all';
    const turn = turnScopeTrees(scope.toLowerCase());

    if (turn) {
        const known = listChats(store.db, projectId, actor).some(
            ({ lastRun }) => lastRun?.startTree === turn.startTree && lastRun.endTree === turn.endTree
        );
        if (known) return;
    } else if (workspaceId && (scope === 'all' || scope === 'branch' || scope === 'uncommitted')) {
        const chats = chatsOfWorkspace(store.db, workspaceId);
        // `requireChat` throws for a chat of anybody else, so one of those in the worktree closes it.
        for (const id of chats) requireChat(store, id, actor);
        if (chats.length > 0) return;
    }
    throw notFound('Changes', workspaceId ?? scope);
}
