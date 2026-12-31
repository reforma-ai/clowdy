import { createHash, randomUUID } from 'node:crypto';

import { LOCAL_OWNER_ACTOR } from '../actor';
import { backendLinkOf } from '../backend/client';
import { gitRead } from '../domain/git';
import { requireProject } from '../domain/projects';
import { conflict, errorMessage, unauthorized } from '../errors';

import type { RemovedChatWorkspace } from '../domain/workspaceRemoval';
import type { Services } from './context';

/** `origin` is asked over the network. */
const LS_REMOTE_TIMEOUT_MS = 20_000;

/**
 * Deletes the branch of a removed worktree on `origin`, with the permission `workspace.remove` asks for: Team GitHub in a linked space when it is granted, else the machine
 * owner's own access. Never throws: what went wrong is the warning. A branch that `origin` no longer has (the forge deleted it with the merge) is what was asked for.
 */
export async function deleteOriginBranch(
    services: Services,
    projectId: string,
    { folder, branch, pin }: NonNullable<RemovedChatWorkspace['origin']>,
    operationPrefix = 'chat-worktree'
): Promise<string | undefined> {
    const { store, config, gitSwitch, deleteLinkedOrigin, actor = LOCAL_OWNER_ACTOR } = services;
    const cwd = folder.path;
    const forget = () =>
        gitRead(cwd, ['update-ref', '-d', `refs/remotes/origin/${branch}`, ...(pin ? [pin.commit] : [])]);

    try {
        if (!pin) throw conflict('Its address or its last fetched commit could not be confirmed');

        const project = requireProject(store, projectId);
        const linked = backendLinkOf(config.dataDir, projectId) !== undefined;
        const beforeEffect = () => undefined;

        if (linked && deleteLinkedOrigin) {
            const status = await deleteLinkedOrigin({
                actor,
                project,
                folderId: folder.id,
                record: {
                    operationId: `${operationPrefix}:${randomUUID()}`,
                    journalId: randomUUID(),
                    fingerprint: createHash('sha256')
                        .update(JSON.stringify([projectId, folder.id, pin]))
                        .digest('hex'),
                    path: cwd,
                },
                origin: pin,
                beforeEffect,
            });

            if (status === 'deleted') {
                await forget();

                return undefined;
            }
        }

        if (!actor.owner) {
            throw unauthorized(
                linked
                    ? 'Team GitHub permission is required to delete remote branches on a shared machine'
                    : 'Only the machine owner can delete remote branches'
            );
        }

        await gitSwitch.deleteConfirmedOriginBranch(project, { folder, path: cwd }, pin, beforeEffect);

        return undefined;
    } catch (error) {
        if (await isGoneOnOrigin(services, cwd, branch)) {
            await forget();

            return undefined;
        }

        // One sentence: advice such as "Preview the removal again" has nothing left to act on.
        const [reason = ''] = errorMessage(error).split(/\.(?:\s|$)/);

        return `Couldn't delete ${branch} on origin: ${reason}`;
    }
}

/** Whether `origin` answers that it has no such branch. One that does not answer is a no. */
async function isGoneOnOrigin({ gitSwitch }: Services, cwd: string, branch: string): Promise<boolean> {
    try {
        const env = await gitSwitch.environment.of(cwd);
        const listed = await gitRead(cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], {
            env,
            timeoutMs: LS_REMOTE_TIMEOUT_MS,
        });

        return listed.ok && listed.stdout.trim() === '';
    } catch {
        return false;
    }
}
