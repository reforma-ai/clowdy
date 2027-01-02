import { z } from 'zod';

import { CommandError } from '../../../errors';
import {
    commentOnPullRequest,
    listPullRequests,
    OPEN_PULL_REQUEST,
    openPullRequest,
    openPullRequestOf,
    readPullRequestHead,
} from '../../../git/gitHubPullRequests';
import { isGitHubComRemote, parseRemote } from '../../../git/githubRemote';
import { accessProblemOf, GitHubApi } from '../../../github/api';
import { automationActor } from '../../automationDevices/access';
import { isChatOfRun } from '../../automations/chatRun';
import { queryOne } from '../../database';
import { BackendError } from '../../errors';
import { validRemoteBranchName } from '../../githubChannel';
import { tokensFor } from '../../githubOperations';
import { GitHubRefused } from '../../githubRefusal';
import { readSpaceFolders } from '../../tasks/folders';
import { executionHeaders, printableIdSchema, readParsedJson, safePositiveInt } from '../validation';
import { githubRepositorySchema } from './githubExecution';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { Server } from 'bun';
import type { BackendTransaction } from '../../database';
import type { InternalGitHubOperation } from '../../githubPermissions';
import type { WorkerSocketData } from '../workerHub';
import type { BackendRouteServices } from './types';

/** Longer than the longest Git operation a channel carries, with the requests to GitHub around it. */
const REQUEST_SECONDS = 230;

const target = { chatId: printableIdSchema, folderId: printableIdSchema, repository: githubRepositorySchema };
const branch = z.string().refine(validRemoteBranchName);

const gitSchema = z.strictObject({
    ...target,
    operation: z.enum(['fetch', 'push']),
    /** The device's own ID of what waits for the access. */
    request: printableIdSchema,
    /** The branch a push changes. */
    branch: branch.optional(),
});

const pullRequestsSchema = z.strictObject({
    ...target,
    action: z.union([
        z.strictObject({
            open: z.strictObject({
                title: z.string().trim().min(1).max(256),
                body: z.string().max(65_536),
                head: branch,
                commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
                base: branch.optional(),
                draft: z.boolean().optional(),
            }),
        }),
        z.strictObject({
            list: z.strictObject({
                state: z.enum(['open', 'closed', 'all']).optional(),
                head: z.string().min(1).max(300).optional(),
                base: branch.optional(),
                limit: z.number().int().min(1).max(100).optional(),
            }),
        }),
        z.strictObject({ read: z.strictObject({ number: safePositiveInt }) }),
        z.strictObject({
            comment: z.strictObject({ number: safePositiveInt, body: z.string().trim().min(1).max(65_536) }),
        }),
    ]),
});
type PullRequestAction = z.infer<typeof pullRequestsSchema>['action'];

interface Target {
    spaceId: string;
    chatId: string;
    folderId: string;
    repository: string;
    /** The run the device says the chat is of. */
    runId?: string;
}

/**
 * Who an operation is done for: the Automations account, in one of its chats on the device that asks. Everything is read again each time, so what was lost a moment ago is
 * refused, and the reason is told.
 */
async function accountOf(
    services: BackendRouteServices,
    tx: BackendTransaction,
    token: string,
    { spaceId, chatId, folderId, repository, runId }: Target
): Promise<{ machineId: string; account: Extract<BackendPrincipal, { kind: 'client' }> }> {
    const { store } = services;
    const worker = await store.authenticate(tx, token);
    if (worker.kind !== 'worker') throw new BackendError('forbidden');
    const { machineId } = worker;
    const actor = await automationActor(tx, store, machineId, spaceId).catch(error => {
        throw error instanceof BackendError ? new GitHubRefused('device_access_lost') : error;
    });
    // In a Personal organization automations work as the person, with the Git of their own device.
    if (actor.kind !== 'account') throw new GitHubRefused('not_automation_chat');
    const chat = await queryOne<{ ownerUserId: string }>(
        tx,
        'SELECT "ownerUserId" FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3',
        [chatId, spaceId, machineId]
    );
    if (!chat) throw new GitHubRefused('unknown_chat');
    if (chat.ownerUserId !== actor.userId) throw new GitHubRefused('not_automation_chat');
    if (!(await isChatOfRun(tx, { machineId, spaceId, chatId, runId }))) throw new GitHubRefused('no_run');
    const url = (await readSpaceFolders(tx, spaceId)).find(({ id }) => id === folderId)?.git?.url;
    const remote = url && isGitHubComRemote(url) ? parseRemote(url) : undefined;
    if (!remote || `${remote.owner}/${remote.name}`.toLowerCase() !== repository)
        throw new GitHubRefused('other_repository');
    return { machineId, account: { backendId: store.backendId, kind: 'client', userId: actor.userId } };
}

/**
 * One operation with a token that is made for it, ends with it and never comes out of here. `work` gives what it came to, also a failure that may be told: what is thrown in
 * there loses its words.
 */
async function withAccess<T>(
    services: BackendRouteServices,
    token: string,
    target: Target,
    operation: Exclude<InternalGitHubOperation, 'delete_branch'>,
    work: (credential: string, who: Awaited<ReturnType<typeof accountOf>>) => Promise<T>
): Promise<T> {
    const { store, github, githubIssuer } = services;
    if (!githubIssuer) throw new GitHubRefused('not_configured');
    const { who, authorization } = await store.db.write(async tx => {
        const who = await accountOf(services, tx, token, target);
        const lease = await github.authorizeOperation(
            tx,
            who.account,
            target.spaceId,
            who.machineId,
            target.repository,
            operation
        );
        return { who, authorization: lease.authorization };
    });
    let outcome: { value: T } | { error: BackendError } | undefined;
    try {
        await github.execute(
            { backendId: store.backendId, kind: 'worker', machineId: who.machineId },
            authorization,
            githubIssuer,
            async credential => {
                await store.db.read(tx => accountOf(services, tx, token, target));
                try {
                    outcome = { value: await work(credential, who) };
                } catch (error) {
                    outcome = { error: toldOf(error) };
                }
            }
        );
    } catch (error) {
        if (!outcome) throw error;
        // It is done, and to call it failed would have it done twice. The token ends by itself within the hour.
        console.error('A GitHub token of an Organization could not be revoked');
    }
    if (!outcome) throw new GitHubRefused('unavailable');
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
}

/** What a failure inside an operation is said to be. The words of `CommandError` are our own and name no credential. */
function toldOf(error: unknown): BackendError {
    if (error instanceof BackendError) return error;
    if (!(error instanceof CommandError)) return new GitHubRefused('unavailable');
    const problem = accessProblemOf(error);
    if (problem) return new GitHubRefused(problem === 'unavailable' ? 'unavailable' : 'access_ended');
    const open = openPullRequestOf(error);
    return new BackendError(
        error.code === 'invalid' ? 'invalid' : 'conflict',
        error.message,
        undefined,
        open ? { reason: OPEN_PULL_REQUEST, url: open } : undefined
    );
}

async function defaultBranchOf(
    { githubFetch }: BackendRouteServices,
    repository: string,
    credential: string
): Promise<string> {
    const api = new GitHubApi({
        tokens: tokensFor(repository, credential),
        ...(githubFetch && { fetch: githubFetch }),
    });
    const [owner, name] = repository.split('/') as [string, string];
    try {
        const { status, body } = await api.repository(owner, name, call => call('GET', `/repos/${owner}/${name}`));
        const found = (body as { default_branch?: unknown } | undefined)?.default_branch;
        if (status !== 200 || typeof found !== 'string') throw new GitHubRefused('unavailable');
        return found;
    } finally {
        api.stop();
    }
}

/** The Git of an automation chat: the access goes to the device over its own channel, where what asked for it waits. */
export async function handleAutomationGit(
    services: BackendRouteServices,
    request: Request,
    server: Server<WorkerSocketData>,
    token: string,
    spaceId: string
): Promise<Response> {
    server.timeout(request, REQUEST_SECONDS);
    const { operation, request: id, branch, ...body } = await readParsedJson(request, gitSchema);
    if (operation === 'push' && branch === undefined) throw new BackendError('invalid');
    const { automationRunId: runId } = executionHeaders(request);
    const target = { ...body, spaceId, repository: body.repository.toLowerCase(), runId };
    const { store, github, hub } = services;
    await withAccess(services, token, target, operation, async (credential, { machineId, account }) => {
        if (branch !== undefined) {
            const grants = await store.db.read(tx => github.get(tx, account, spaceId));
            const grant = grants.find(({ repository }) => repository === target.repository);
            // Whoever may merge may change the default branch. Everybody else goes through a pull request.
            if (
                !grant?.operations.includes('merge_pull_request') &&
                branch === (await defaultBranchOf(services, target.repository, credential))
            )
                throw new GitHubRefused('default_branch');
        }
        const socket = hub.sockets.get(machineId);
        if (!socket?.data.ready || !socket.data.git) throw new GitHubRefused('device_busy');
        await socket.data.git
            .execute(
                {
                    backendId: store.backendId,
                    machineId,
                    spaceId,
                    chatId: target.chatId,
                    folderId: target.folderId,
                    actorUserId: account.userId,
                    repository: target.repository,
                    operation,
                    request: id,
                },
                credential
            )
            .catch(() => {
                throw new GitHubRefused('device_busy');
            });
    });
    return Response.json({ ok: true });
}

const operationOf = (action: PullRequestAction) =>
    'open' in action ? 'create_pull_request' : 'comment' in action ? 'comment_pull_request' : 'read_pull_requests';

/** The pull requests of an automation chat. Cloud asks GitHub itself, so this access never reaches the device. */
export async function handleAutomationPullRequests(
    services: BackendRouteServices,
    request: Request,
    server: Server<WorkerSocketData>,
    token: string,
    spaceId: string
): Promise<Response> {
    server.timeout(request, REQUEST_SECONDS);
    const { action, ...body } = await readParsedJson(request, pullRequestsSchema);
    const { automationRunId: runId } = executionHeaders(request);
    const target = { ...body, spaceId, repository: body.repository.toLowerCase(), runId };
    // As the device wrote it: GitHub finds a branch by `owner:branch` only with the owner's own letters.
    const [owner, name] = body.repository.split('/') as [string, string];
    const repo = { owner, name };
    const answer = await withAccess<object>(services, token, target, operationOf(action), async credential => {
        const api = new GitHubApi({
            tokens: tokensFor(target.repository, credential),
            ...(services.githubFetch && { fetch: services.githubFetch }),
        });
        try {
            if ('open' in action) return await openPullRequest(api, repo, action.open, request.signal);
            if ('comment' in action) return await commentOnPullRequest(api, repo, action.comment, request.signal);
            if ('read' in action) return await readPullRequestHead(api, repo, action.read.number, request.signal);
            return { pullRequests: await listPullRequests(api, repo, action.list, request.signal) };
        } finally {
            api.stop();
        }
    });
    return Response.json(answer);
}
