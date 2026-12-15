import { resolve } from 'node:path';
import { mainFolder } from '@clowdy/protocol';
import { z } from 'zod';

import { readGitAutoSync, readPullRequestAttribution } from '../db/appSettings';
import { getChat } from '../db/chats';
import { getRunWork } from '../db/runs';
import { getWorkspace } from '../db/workspaces';
import { gitAnswer } from '../domain/git';
import { type Place, workingFolder } from '../domain/places';
import { samePlace } from '../domain/workspaces';
import { errorMessage } from '../errors';
import { rebaseUnderWay, workingTreeRoot } from '../git/state';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

const HEADS = 'refs/heads/';

function resolveCommitPlace(deps: ToolDeps, run: Run, root: string): Place | undefined {
    const project = deps.runs.projectOf(run);
    const chat = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;
    if (chat?.workspace && samePlace(root, chat.workspace.path)) {
        const folder = project.folders.find(candidate => candidate.id === chat.workspace!.folderId);
        if (!folder) return undefined;
        const workspace = getWorkspace(deps.store.db, chat.workspace.id);
        return { folder, ...(workspace && { workspace }), path: root };
    }

    const folder = project.folders.find(candidate => samePlace(root, candidate.path));
    if (folder) return { folder, path: root };

    const work = getRunWork(deps.store.db, run.id);
    if (work.cwd && samePlace(root, work.cwd)) return { folder: mainFolder(project), path: root };

    return undefined;
}

export function gitTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    return [
        defineTool(
            'git_pr_attribution',
            'Reads the current Clowdy attribution preference for commits and pull requests',
            z.object({}),
            () => ({ enabled: readPullRequestAttribution(deps.store.db) }),
            { cli: {} }
        ),
        defineTool(
            'git_post_commit',
            'Runs Clowdy post-commit sync to push new commits to origin when enabled',
            z.object({
                cwd: z.string().optional().describe('Working directory where git commit ran'),
            }),
            async ({ cwd }) => {
                if (!readGitAutoSync(deps.store.db)) return { synced: false, reason: 'disabled' };
                if (!deps.gitRemote) return { synced: false, reason: 'unavailable' };

                const policy = deps.runs.policyOf(run);
                if (policy.level !== 'off' && policy.delivery.mode === 'merge-checkout') {
                    return { synced: false, reason: 'merge-checkout' };
                }

                const project = deps.runs.projectOf(run);
                const chat = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;
                const work = getRunWork(deps.store.db, run.id);
                const target = cwd?.trim() ? resolve(cwd.trim()) : workingFolder(project, chat, work.cwd);
                const root = await workingTreeRoot(target);
                if (!root) return { synced: false, reason: 'not-a-repository' };

                const place = resolveCommitPlace(deps, run, root);
                if (!place) return { synced: false, reason: 'outside-project' };

                if ((await gitAnswer(root, ['remote', 'get-url', 'origin'])) === undefined) {
                    return { synced: false, reason: 'no-origin' };
                }

                const ref = await gitAnswer(root, ['symbolic-ref', '--quiet', 'HEAD']);
                if (!ref?.startsWith(HEADS)) return { synced: false, reason: 'detached' };
                const branch = ref.slice(HEADS.length);

                const [merging, rebasing, remote, merge] = await Promise.all([
                    Promise.all(
                        ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].map(name =>
                            gitAnswer(root, ['rev-parse', '-q', '--verify', name])
                        )
                    ),
                    rebaseUnderWay(root),
                    gitAnswer(root, ['config', '--get', `branch.${branch}.remote`]),
                    gitAnswer(root, ['config', '--get', `branch.${branch}.merge`]),
                ]);

                if (merging.some(value => value !== undefined) || rebasing) {
                    return { synced: false, reason: 'in-progress' };
                }
                if (
                    (remote !== undefined && remote !== 'origin') ||
                    (merge !== undefined && !merge.startsWith(HEADS))
                ) {
                    return { synced: false, reason: 'foreign-upstream' };
                }

                try {
                    const pushed = await deps.gitRemote.push(place);
                    return {
                        synced: true,
                        branch,
                        published: pushed.action === 'push' && pushed.published === true,
                    };
                } catch (error) {
                    return { synced: false, branch, error: errorMessage(error) };
                }
            },
            { cli: {} }
        ),
    ];
}
