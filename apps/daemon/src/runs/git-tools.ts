import { resolve } from 'node:path';
import { mainFolder } from '@clowdy/protocol';
import { z } from 'zod';

import { type ActorContext, actorOfOwner, getChatOwner, getRunOwner, isWorkspaceVisible } from '../actor';
import { workerStoreFor } from '../backend/client';
import { readGitAutoSync, readPullRequestAttribution } from '../db/appSettings';
import { automationBlocksAutoPush } from '../db/automationRuns';
import { getChat } from '../db/chats';
import { getRunWork } from '../db/runs';
import { recordUsage } from '../db/usage';
import { getWorkspace, listWorkspacesOfProject } from '../db/workspaces';
import { tryLinkChatPullRequest } from '../domain/chatPullRequests';
import { gitAnswer } from '../domain/git';
import { type Place, workingFolder } from '../domain/places';
import { samePlace } from '../domain/workspaces';
import { errorMessage, invalid, unauthorized, unavailable } from '../errors';
import { checkoutAt, nativePullRequestHint } from '../git/agentGit';
import { mergeableHead, pullRequestNumber } from '../git/createPullRequest';
import { openPullRequestOf } from '../git/gitHubPullRequests';
import { rebaseUnderWay, workingTreeRoot } from '../git/state';
import { MERGE_METHODS } from './pullRequestMerge';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

const HEADS = 'refs/heads/';

/** Whose the run is, as the routes know them: an agent may work where the person it works for may. */
function actorOf(deps: ToolDeps, run: Run): ActorContext {
    const owner = run.chatId ? getChatOwner(deps.store.db, run.chatId) : getRunOwner(deps.store.db, run.id);

    return actorOfOwner(owner, run.projectId);
}

/**
 * The place of a checkout for the network commands of a run: the ones of `resolveCommitPlace`, or another worktree of the same person's in the Space (one of their threads). A
 * member's run has none once the Space is no longer linked to the backend that knows the member.
 */
function resolveNetworkPlace(deps: ToolDeps, run: Run, root: string): Place | undefined {
    const actor = actorOf(deps, run);

    if (
        !actor.owner &&
        workerStoreFor(deps.config.dataDir).linkOf(run.projectId)?.membership.backendId !== actor.backendId
    )
        return undefined;

    const project = deps.runs.projectOf(run);
    const known = listWorkspacesOfProject(deps.store.db, project.id).find(each => samePlace(each.path, root));

    if (known) {
        const folder = project.folders.find(({ id }) => id === known.folderId);
        return folder && isWorkspaceVisible(deps.store.db, known.id, actor)
            ? { folder, workspace: known, path: root }
            : undefined;
    }

    return resolveCommitPlace(deps, run, root);
}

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

async function resolveAppPlace(
    deps: ToolDeps,
    run: Run,
    cwd: string | undefined
): Promise<{ root: string; place: Place }> {
    const project = deps.runs.projectOf(run);
    const chat = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;
    const target = cwd?.trim()
        ? resolve(cwd.trim())
        : workingFolder(project, chat, getRunWork(deps.store.db, run.id).cwd);
    const root = await checkoutAt(target);
    if (!root) throw invalid(`${target} is not in a git repository`);
    const place = resolveNetworkPlace(deps, run, root);
    if (!place) throw invalid("This checkout is not the chat's own or a folder of its Space");

    return { root, place };
}

function parseWorkflowInputs(entries: readonly string[] | undefined): Record<string, string> | undefined {
    if (!entries?.length) return undefined;
    const inputs: Record<string, string> = {};
    for (const entry of entries) {
        const sep = entry.indexOf('=');
        if (sep <= 0) throw invalid(`Workflow input "${entry}" must be key=value`);
        const key = entry.slice(0, sep).trim();
        const value = entry.slice(sep + 1);
        if (!key) throw invalid(`Workflow input "${entry}" must be key=value`);
        inputs[key] = value;
    }

    return inputs;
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
                if (automationBlocksAutoPush(deps.store.db, run.chatId)) {
                    return { synced: false, reason: 'automation-local' };
                }
                if (!deps.gitRemote) return { synced: false, reason: 'unavailable' };

                const policy = deps.runs.policyOf(run);
                if (policy.delivery.mode === 'merge-checkout') {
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
        defineTool(
            'git_carry',
            'Runs the git push, pull or fetch of your shell where the repository uses the Clowdy GitHub App. Your git calls it by itself: type plain git',
            z.object({
                args: z.array(z.string().max(4096)).max(200).describe('The arguments git was given'),
                cwd: z.string().max(4096).describe('Working directory where git ran'),
                gitDir: z.string().max(4096).optional(),
                workTree: z.string().max(4096).optional(),
            }),
            request =>
                deps.agentGit?.carry(request, root => resolveNetworkPlace(deps, run, root)) ?? { carried: false },
            { cli: {} }
        ),
        defineTool(
            'git_pr_create',
            'Opens a pull request from the current branch where the repository uses the Clowdy GitHub App, which gh cannot use. Push first. Links it to this chat',
            z.object({
                title: z.string().min(1).max(256).describe('Title'),
                body: z.string().max(60_000).describe('Description, in Markdown'),
                base: z
                    .string()
                    .min(1)
                    .max(250)
                    .optional()
                    .describe(
                        "Branch to merge into; the base of the chat's worktree, else the repository's default branch"
                    ),
                draft: z.boolean().optional().describe('Open it as a draft'),
                cwd: z.string().optional().describe('Folder of the repository; the current one'),
            }),
            async ({ cwd, ...request }, signal) => {
                if (!deps.pullRequests) throw unavailable('Pull requests are unavailable');
                const { root, place } = await resolveAppPlace(deps, run, cwd);
                const { organizationGitHub } = deps;
                const access = await organizationGitHub?.accessTo(root, 'create_pull_request');
                if (!access && !(await deps.pullRequests.usesApp(place))) throw await nativePullRequestHint(root);

                let attribution = false;
                try {
                    attribution = readPullRequestAttribution(deps.store.db);
                } catch {
                    // A stored value that is no choice adds nothing to the text.
                }

                const link = (url: string, branch?: string) => {
                    if (!run.chatId) return;
                    const { id: folderId } = place.folder;
                    tryLinkChatPullRequest(deps.store, {
                        chatId: run.chatId,
                        url,
                        ...(branch && { branch }),
                        folderId,
                    });
                };
                const opened = await deps.pullRequests
                    .open(
                        place,
                        { ...request, attribution },
                        signal,
                        access && ((_repo, pull) => organizationGitHub!.open(access, pull))
                    )
                    .catch(async error => {
                        // The answer that it was opened can be lost on its way. It is the chat's all the same.
                        const open = openPullRequestOf(error);
                        if (open) link(open, await gitAnswer(root, ['branch', '--show-current']));
                        throw error;
                    });
                recordUsage(deps.store.db, {
                    projectId: run.projectId,
                    at: Date.now(),
                    pullRequests: 1,
                    agentPullRequests: 1,
                });
                link(opened.url, opened.branch);
                return opened;
            },
            { cli: {} }
        ),
        defineTool(
            'git_pr_list',
            'Lists pull requests of the repository where it uses the Clowdy GitHub App, which gh cannot read',
            z.object({
                state: z.enum(['open', 'closed', 'all']).optional().describe('Pull request state (default: open)'),
                head: z.string().min(1).max(250).optional().describe('Filter by head branch name (or owner:branch)'),
                base: z.string().min(1).max(250).optional().describe('Filter by base branch name'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(100)
                    .optional()
                    .describe('Maximum pull requests to return (default: 30)'),
                cwd: z.string().optional().describe('Folder of the repository; the current one'),
            }),
            async ({ cwd, ...request }, signal) => {
                if (!deps.pullRequests) throw unavailable('Pull requests are unavailable');
                const { root, place } = await resolveAppPlace(deps, run, cwd);
                const access = await deps.organizationGitHub?.accessTo(root, 'create_pull_request');
                if (access)
                    return {
                        repository: `${access.repo.owner}/${access.repo.name}`,
                        pullRequests: await deps.organizationGitHub!.list(access, request),
                    };
                if (!(await deps.pullRequests.usesApp(place))) throw await nativePullRequestHint(root, 'list');

                return deps.pullRequests.list(place, request, signal);
            },
            { cli: {} }
        ),
        defineTool(
            'git_pr_comment',
            'Comments on a pull request of the repository where it uses the Clowdy GitHub App, which gh cannot use',
            z.object({
                url: z.string().min(1).max(2048).describe('Pull request URL or number'),
                body: z.string().trim().min(1).max(60_000).describe('The comment, in Markdown'),
                cwd: z.string().optional().describe('Folder of the repository; the current one'),
            }),
            async ({ cwd, url, body }, signal) => {
                if (!deps.pullRequests) throw unavailable('Pull requests are unavailable');
                const { root, place } = await resolveAppPlace(deps, run, cwd);
                const access = await deps.organizationGitHub?.accessTo(root, 'create_pull_request');
                if (access)
                    return deps.organizationGitHub!.comment(access, {
                        number: pullRequestNumber(url, access.repo),
                        body,
                    });
                if (!(await deps.pullRequests.usesApp(place))) throw await nativePullRequestHint(root, 'comment');

                return deps.pullRequests.comment(place, { url, body }, signal);
            },
            { cli: { positional: ['url'] } }
        ),
        defineTool(
            'git_pr_merge',
            'Merges a pull request through the Clowdy GitHub App when gh cannot merge it. Uses Merge when ready checks when enabled on the chat, or merges an open PR of the Space repository when authorized',
            z.object({
                url: z.string().min(1).max(2048).describe('Pull request URL or number'),
                sha: z
                    .string()
                    .regex(/^[a-f0-9]{40}$/)
                    .optional()
                    .describe(
                        'The full commit SHA to pin (required for Merge when ready and in a chat of an automation)'
                    ),
                method: z.enum(MERGE_METHODS).describe("The way of the project's rules"),
                cwd: z.string().optional().describe('Folder of the repository; the current one'),
            }),
            async ({ cwd, url, sha, method }, signal) => {
                if (deps.prTriage?.isMergeWhenReadyEnabled?.(run)) {
                    if (!sha) throw invalid('Give --sha <full commit sha> when Merge when ready is enabled');
                    return deps.prTriage.mergeReady(run, { url, sha, method }, signal);
                }

                if (!deps.pullRequests) throw unavailable('Merging is unavailable');
                const { root, place } = await resolveAppPlace(deps, run, cwd);
                // A repository the Organization granted is merged with its access or not at all, as everywhere else.
                const access = await deps.organizationGitHub?.grantOf(root);
                if (access) {
                    if (!access.grant.operations.includes('merge_pull_request'))
                        throw unauthorized(
                            'The GitHub connection of the Organization is not allowed to merge pull requests here. An administrator can allow it'
                        );
                    if (!sha) throw invalid('Give --sha <full commit sha>, the commit that was checked');
                    const number = pullRequestNumber(url, access.repo);
                    const live = await deps.organizationGitHub!.read(access, number);
                    const merged = await deps.organizationGitHub!.merge(access, {
                        number,
                        sha: mergeableHead(live, sha),
                        method,
                    });
                    return { url: live.url, sha: merged.sha };
                }
                if (!(await deps.pullRequests.usesApp(place))) throw await nativePullRequestHint(root, 'merge');
                if (!actorOf(deps, run).owner) {
                    throw unauthorized('A chat on a shared device needs Team GitHub access to merge a pull request');
                }

                return deps.pullRequests.merge(place, { url, sha, method }, signal);
            },
            { cli: { positional: ['url'] } }
        ),
        defineTool(
            'git_workflow_run',
            'Triggers a GitHub Actions workflow_dispatch run where the repository uses the Clowdy GitHub App, which gh cannot use',
            z.object({
                workflow: z
                    .string()
                    .min(1)
                    .max(256)
                    .describe('Workflow file name (for example prepare-stable-release.yml) or numeric workflow ID'),
                ref: z
                    .string()
                    .min(1)
                    .max(250)
                    .optional()
                    .describe('Branch or tag to run the workflow on (defaults to the repository default branch)'),
                input: z
                    .array(z.string().min(1).max(4096))
                    .max(20)
                    .optional()
                    .describe('Workflow input as key=value (repeat for multiple inputs)'),
                cwd: z.string().optional().describe('Folder of the repository; the current one'),
            }),
            async ({ cwd, workflow, ref, input }, signal) => {
                if (!deps.pullRequests) throw unavailable('Workflow dispatch is unavailable');
                const { root, place } = await resolveAppPlace(deps, run, cwd);
                if (!(await deps.pullRequests.usesApp(place))) {
                    throw unavailable(
                        'This repository does not use the Clowdy GitHub App. Run the workflow with gh workflow run'
                    );
                }
                if (!actorOf(deps, run).owner) {
                    throw unauthorized(
                        "A chat on a shared device cannot dispatch workflows with the device owner's GitHub account"
                    );
                }

                const inputs = parseWorkflowInputs(input);

                return deps.pullRequests.dispatchWorkflow(place, { workflow, ref, inputs }, signal);
            },
            { cli: { positional: ['workflow'] } }
        ),
    ];
}
