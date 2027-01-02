import { type AutomationCaller, allowsAutomationCommand, allowsAutomationOperation } from '@clowdy/protocol';

import { type ActorContext, assertProjectAccess, getChatOwner, isOwnerVisible } from '../../actor';
import { listProjects } from '../../db/projects';
import { chatsOfWorkspace, getWorkspace, listWorkspaces } from '../../db/workspaces';
import { placeOf, samePlace } from '../../domain/workspaces';
import { CommandError, conflict, notFound } from '../../errors';
import { isBelow } from '../../fs/paths';

import type { AutomationChangesRefusal, BackendWorkspaceRoute } from '@clowdy/protocol';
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
    if (!allowsAutomationOperation(caller, route.operation))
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

const sharedFolder = () =>
    conflict('This chat works in a folder other people may work in too, so its changes are not shown here', {
        reason: 'shared_folder',
    } satisfies AutomationChangesRefusal);

/**
 * Changes are read only in a worktree that Clowdy made for an automation chat and that holds such chats and no other, in any project: two projects with the
 * same repository have a row each for one folder. What changed in a folder people share, also during one turn of the chat, may be somebody else's work.
 */
function assertChangesOfChat(store: Store, actor: ActorContext, projectId: string, query: URLSearchParams): void {
    const workspaceId = query.get('workspaceId');
    if (!workspaceId) throw sharedFolder();
    const workspace = getWorkspace(store.db, workspaceId);
    const isOwn = (id: string) => isOwnerVisible(getChatOwner(store.db, id), actor);
    if (workspace?.projectId !== projectId || !chatsOfWorkspace(store.db, workspaceId).some(isOwn))
        throw notFound('Changes', workspaceId);
    const isMadeForIt = workspace.managed && workspace.ownerUserId === actor.userId;
    const isAlone = listWorkspaces(store.db)
        .filter(each => each.id === workspaceId || samePlace(each.path, workspace.path))
        .every(each => chatsOfWorkspace(store.db, each.id).every(isOwn));
    // A chat in the folder of a project has no row of a worktree.
    const isProjectFolder = listProjects(store.db).some(({ folders }) =>
        folders.some(folder => isBelow(placeOf(workspace.path), placeOf(folder.path), { allowSelf: true }))
    );
    if (!isMadeForIt || !isAlone || isProjectFolder) throw sharedFolder();
    const scope = query.get('scope') ?? 'all';
    if (scope !== 'all' && scope !== 'branch' && scope !== 'uncommitted') throw notFound('Changes', scope);
}
