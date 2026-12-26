import type { Command } from '@clowdy/protocol';

/**
 * The requests that write but never touch a file, a branch or a worktree, and that the app sends as the person clicks and types. They leave alone what the lists of worktrees keep of the trees
 * (`forgetTreeReads`): forgetting it costs one `git status` per worktree at the next list. Every write that is not named here forgets it, so a new route or command is slow and never stale.
 */
const HARMLESS_ROUTES = [
    /^\/v1\/projects\/[^/]+\/chat-read$/,
    /^\/v1\/projects\/[^/]+\/composer-drafts$/,
    /^\/v1\/projects\/[^/]+\/new-chat-drafts\/[^/]+$/,
    /^\/v1\/projects\/[^/]+\/ui-order$/,
    /^\/v1\/projects\/[^/]+\/annotation-draft-state$/,
    /^\/v1\/projects\/[^/]+\/annotation-drafts$/,
    /^\/v1\/projects\/[^/]+\/annotation-capture-pins\/[^/]+$/,
    /^\/v1\/projects\/[^/]+\/annotation-images(?:\/[^/]+)?$/,
    /^\/v1\/projects\/[^/]+\/attachments(?:\/[^/]+)?$/,
    /^\/v1\/projects\/[^/]+\/chats\/[^/]+\/pull-requests$/,
    /^\/v1\/projects\/[^/]+\/git\/viewed$/,
    /^\/v1\/projects\/[^/]+\/git\/message$/,
    /^\/v1\/projects\/[^/]+\/git\/pull-requests\/archive$/,
    /^\/v1\/projects\/[^/]+\/fs\/search$/,
    /^\/v1\/browser-settings$/,
    /^\/v1\/power$/,
];

/** Git writes in one tree, which forget that tree themselves when they end (`gitOperation` with a path): the other worktrees of the repository did not change. */
const ONE_TREE_ROUTES = /^\/v1\/projects\/[^/]+\/git\/(?:commit|discard|stash|switch|branch-create)$/;

/** What a turn does to its tree is not the command's: the run that comes to rest forgets it (`treeReadsAfterRest`). */
const HARMLESS_COMMANDS: ReadonlySet<Command['type']> = new Set<Command['type']>([
    'project.reorder',
    'chat.rename',
    'chat.setMode',
    'chat.setAutopilot',
    'chat.setModel',
    'chat.compact',
    'chat.send',
    'chat.sendQueued',
    'chat.removeQueued',
    'chat.moveQueued',
    'task.update',
    'task.comment.add',
    'task.comment.edit',
    'task.comment.delete',
    'run.answer',
    'run.answerWithNote',
    'run.decide',
    'run.cancelQuestion',
    'run.cancelQuestionTimeout',
]);

export const COMMANDS_PATH = '/v1/commands';

/** Whether the server forgets the kept reads around this request. The commands' own route does it for them, once it knows which command came. */
export function routeChangesTrees(method: string, pathname: string): boolean {
    return (
        method !== 'GET' &&
        pathname !== COMMANDS_PATH &&
        !ONE_TREE_ROUTES.test(pathname) &&
        !HARMLESS_ROUTES.some(route => route.test(pathname))
    );
}

export function commandChangesTrees(type: Command['type']): boolean {
    return !HARMLESS_COMMANDS.has(type);
}
