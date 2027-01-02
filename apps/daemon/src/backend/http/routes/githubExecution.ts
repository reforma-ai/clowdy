import { z } from 'zod';

import { isGitHubComRemote, parseRemote } from '../../../git/githubRemote';
import { isChatOfRun } from '../../automations/chatRun';
import { BackendError } from '../../errors';
import { validRemoteBranchName } from '../../githubChannel';
import { createTeamPullRequest, mergeTeamPullRequest, readTeamPullRequestMergeReadiness } from '../../githubOperations';
import { GitHubRefused } from '../../githubRefusal';
import { BackendMachines } from '../../machines';
import { findServiceUserKind } from '../../store/serviceUsers';
import { executionHeaders, parseJson, printableIdSchema, readParsedJson, safePositiveInt } from '../validation';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../../database';
import type { BackendRouteServices } from './types';

const pullRequestSchema = z.strictObject({
    title: z.string(),
    body: z.string(),
    head: z.string(),
    base: z.string(),
});

const executeGitHubSchema = z.strictObject({
    identity: z.literal('team'),
    machineId: z.string(),
    operation: z.enum(['clone', 'fetch', 'push', 'create_pull_request']),
    repository: z.string(),
    chatId: z.string(),
    folderId: z.string(),
    pullRequest: pullRequestSchema.optional(),
});

export const githubRepositorySchema = z
    .string()
    .regex(/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i)
    .refine(value => {
        const name = value.split('/')[1];
        return name !== '.' && name !== '..';
    });

const pinnedGitHubGrantSchema = z.strictObject({
    installationId: safePositiveInt,
    repositoryId: safePositiveInt,
    revision: safePositiveInt,
});

const mergeGitHubPullRequestSchema = z.strictObject({
    chatId: printableIdSchema,
    folderId: printableIdSchema,
    repository: githubRepositorySchema,
    grant: pinnedGitHubGrantSchema,
    number: safePositiveInt,
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    method: z.enum(['merge', 'squash', 'rebase']),
});

const mergeReadinessSchema = z.strictObject({
    chatId: printableIdSchema,
    folderId: printableIdSchema,
    repository: githubRepositorySchema,
    number: safePositiveInt,
});

const deleteOriginSchema = z.strictObject({
    spaceId: printableIdSchema,
    folderId: printableIdSchema,
    operationId: printableIdSchema,
    journalId: printableIdSchema,
    fingerprint: printableIdSchema.regex(/^[a-f0-9]{64}$/),
    repository: z.string().min(1),
    actorUserId: printableIdSchema.optional(),
    origin: z.strictObject({
        branch: z.string().refine(value => validRemoteBranchName(value)),
        commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        url: z
            .string()
            .min(1)
            .max(2048)
            .refine(value => !/[\r\n\0]/.test(value)),
    }),
});

export async function executeSpaceGitHub(
    services: BackendRouteServices,
    bearer: string,
    spaceId: string,
    rawBody: unknown
): Promise<{ ok: true }> {
    const { store, github, githubIssuer, tasks, hub } = services;
    if (!githubIssuer) throw new BackendError('forbidden');
    const machines = new BackendMachines(store);
    const parsed = parseJson(rawBody, executeGitHubSchema);
    const { pullRequest, chatId, folderId, ...selection } = parsed;
    const validateTarget = async (tx: BackendTransaction) => {
        const actor = await store.authenticate(tx, bearer);
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        const native = await tx.one<{ machineId: string; ownerUserId: string }>(
            'SELECT "machineId", "ownerUserId" FROM machine_chats WHERE id=$1 AND "spaceId"=$2',
            [chatId, spaceId]
        );
        if (!native || native.ownerUserId !== actor.userId) throw new BackendError('not_found');
        if (native.machineId !== selection.machineId) throw new BackendError('forbidden');
        // Git runs on the machine, so the client needs the approval that every other remote access to it needs.
        const auth = await machines.authorizeWorkspace(
            tx,
            actor,
            selection.machineId,
            await store.credentialId(tx, bearer)
        );
        const { space } = await store.spaceFor(tx, actor, spaceId);
        if (auth.access !== 'owner' && (auth.usableTeamIds === 'all' || !auth.usableTeamIds.includes(space.teamId)))
            throw new BackendError('not_found');
        const folder = (await tasks.folders(tx, actor, spaceId)).find(folder => folder.id === folderId);
        const remote = folder?.git?.url;
        const repository = remote && isGitHubComRemote(remote) && parseRemote(remote);
        if (!repository || `${repository.owner}/${repository.name}`.toLowerCase() !== selection.repository)
            throw new BackendError('forbidden');
        return actor;
    };
    const lease = await store.db.write(async tx => github.authorize(tx, await validateTarget(tx), spaceId, selection));
    const worker = { backendId: store.backendId, kind: 'worker' as const, machineId: lease.machineId };
    if (lease.operation === 'create_pull_request') {
        if (!pullRequest) throw new BackendError('invalid');
        await createTeamPullRequest(
            github,
            githubIssuer,
            worker,
            lease.authorization,
            pullRequest,
            services.githubFetch,
            async () => {
                await store.db.write(validateTarget);
            }
        );
    } else {
        if (pullRequest !== undefined) throw new BackendError('invalid');
        const socket = hub.sockets.get(lease.machineId);
        if (!socket?.data.ready || !socket.data.git) throw new BackendError('conflict', 'The machine is offline');
        const channel = socket.data.git;
        await github.execute(worker, lease.authorization, githubIssuer, async (token, context) => {
            const { actor, machineRow } = await store.db.write(async tx => {
                const actor = await validateTarget(tx);
                const machineRow = await tx.one<{ ownerUserId: string }>(
                    'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
                    [lease.machineId]
                );
                if (!machineRow) throw new BackendError('forbidden');
                return { actor, machineRow };
            });
            if (
                (context.operation !== 'clone' && context.operation !== 'fetch' && context.operation !== 'push') ||
                hub.sockets.get(lease.machineId) !== socket
            )
                throw new BackendError('forbidden');
            return channel.execute(
                {
                    backendId: store.backendId,
                    machineId: lease.machineId,
                    spaceId,
                    chatId,
                    folderId,
                    actorUserId: actor.userId,
                    actorOwner: actor.userId === machineRow.ownerUserId,
                    repository: context.repository,
                    operation: context.operation,
                },
                token
            );
        });
    }
    return { ok: true };
}

export async function handleWorkerGitHubDeleteOrigin(
    services: BackendRouteServices,
    request: Request,
    token: string,
    actor: BackendPrincipal,
    machines: import('../../machines').BackendMachines
): Promise<Response> {
    const { store, github, githubIssuer, tasks, hub } = services;
    if (actor.kind !== 'worker') throw new BackendError('forbidden');
    if (!githubIssuer) return Response.json({ error: 'not_found' }, { status: 404 });
    const body = await readParsedJson(request, deleteOriginSchema);
    const { spaceId, folderId, operationId, journalId, fingerprint, origin } = body;
    const rawRepo = body.repository.toLowerCase();
    const removal = { operationId, journalId, fingerprint, origin };
    const { currentWorker, machineRow, actorUserId, authorization } = await store.db.write(async tx => {
        const currentWorker = await store.authenticate(tx, token);
        if (currentWorker.kind !== 'worker') throw new BackendError('forbidden');
        const machineRow = await tx.one<{ ownerUserId: string }>(
            'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
            [currentWorker.machineId]
        );
        if (!machineRow) throw new BackendError('forbidden');
        const actorUserId = body.actorUserId ?? machineRow.ownerUserId;
        const clientActor: BackendPrincipal = {
            backendId: store.backendId,
            kind: 'client',
            userId: actorUserId,
        };
        const auth = await machines.authorizeWorkspace(tx, clientActor, currentWorker.machineId);
        const { space } = await store.spaceFor(tx, currentWorker, spaceId);
        if (auth.access !== 'owner' && (auth.usableTeamIds === 'all' || !auth.usableTeamIds.includes(space.teamId)))
            throw new BackendError('not_found');
        const folder = (await tasks.folders(tx, clientActor, spaceId)).find(f => f.id === folderId);
        const parsedRemote = folder?.git?.url && isGitHubComRemote(folder.git.url) ? parseRemote(folder.git.url) : null;
        if (!parsedRemote || `${parsedRemote.owner}/${parsedRemote.name}`.toLowerCase() !== rawRepo)
            throw new BackendError('forbidden');
        if (!(await github.get(tx, clientActor, spaceId)).some(grant => grant.repository === rawRepo))
            throw new BackendError('not_found');
        const revision = await github.removalOriginAuthority(
            tx,
            clientActor,
            spaceId,
            currentWorker.machineId,
            rawRepo
        );
        const authorization = await github.authorizeRemovalOrigin(
            tx,
            clientActor,
            spaceId,
            currentWorker.machineId,
            rawRepo,
            revision,
            removal
        );
        return { currentWorker, machineRow, actorUserId, authorization };
    });
    const socket = hub.sockets.get(currentWorker.machineId);
    if (!socket?.data.ready || !socket.data.git) throw new BackendError('conflict');
    await github.execute(currentWorker, authorization, githubIssuer, async (credential, lease) => {
        const active = await store.db.read(tx => store.authenticate(tx, token));
        if (
            active.kind !== 'worker' ||
            active.machineId !== currentWorker.machineId ||
            lease.operation !== 'delete_branch' ||
            JSON.stringify(lease.removal) !== JSON.stringify(removal) ||
            hub.sockets.get(currentWorker.machineId) !== socket
        )
            throw new BackendError('forbidden');
        return socket.data.git!.execute(
            {
                backendId: store.backendId,
                machineId: currentWorker.machineId,
                spaceId,
                chatId: operationId,
                folderId,
                actorUserId,
                actorOwner: actorUserId === machineRow.ownerUserId,
                repository: rawRepo,
                operation: 'delete_branch',
                removal,
            },
            credential
        );
    });
    return Response.json({ ok: true });
}

async function validateWorkerGitHubTarget(
    services: BackendRouteServices,
    tx: BackendTransaction,
    input: {
        token: string;
        actor: BackendPrincipal;
        machines: BackendMachines;
        spaceId: string;
        chatId: string;
        folderId: string;
        repository: string;
        runId?: string;
    }
): Promise<{
    currentWorker: Extract<BackendPrincipal, { kind: 'worker' }>;
    clientActor: Extract<BackendPrincipal, { kind: 'client' }>;
}> {
    const { store, tasks } = services;
    const { token, actor, machines, spaceId, chatId, folderId, repository, runId } = input;
    const currentWorker = await store.authenticate(tx, token);
    if (currentWorker.kind !== 'worker' || actor.kind !== 'worker' || currentWorker.machineId !== actor.machineId)
        throw new BackendError('forbidden');
    const machineRow = await tx.one<{ id: string }>('SELECT id FROM machines WHERE id=$1 AND "revokedAt" IS NULL', [
        currentWorker.machineId,
    ]);
    if (!machineRow) throw new BackendError('forbidden');
    const { space } = await store.spaceFor(tx, currentWorker, spaceId);
    await store.assertSpaceExists(tx, spaceId);
    const registeredChat = await tx.one<{ ownerUserId: string }>(
        'SELECT "ownerUserId" FROM machine_chats WHERE id=$1 AND "spaceId"=$2 AND "machineId"=$3',
        [chatId, spaceId, currentWorker.machineId]
    );
    if (!registeredChat) throw new BackendError('not_found');
    const { machineId } = currentWorker;
    if (
        (await findServiceUserKind(tx, registeredChat.ownerUserId)) !== null &&
        !(await isChatOfRun(tx, { machineId, spaceId, chatId, runId }))
    )
        throw new GitHubRefused('no_run');
    const clientActor: Extract<BackendPrincipal, { kind: 'client' }> = {
        backendId: store.backendId,
        kind: 'client',
        userId: registeredChat.ownerUserId,
    };
    await store.spaceFor(tx, clientActor, spaceId);
    await machines.get(tx, clientActor, currentWorker.machineId, false);
    const auth = await machines.authorizeWorkspace(tx, clientActor, currentWorker.machineId);
    if (auth.access !== 'owner' && (auth.usableTeamIds === 'all' || !auth.usableTeamIds.includes(space.teamId)))
        throw new BackendError('forbidden');
    const folder = (await tasks.folders(tx, clientActor, spaceId)).find(item => item.id === folderId);
    const remote = folder?.git?.url;
    const parsedRemote = remote && isGitHubComRemote(remote) ? parseRemote(remote) : undefined;
    if (!parsedRemote || `${parsedRemote.owner}/${parsedRemote.name}`.toLowerCase() !== repository)
        throw new BackendError('forbidden');
    return { currentWorker, clientActor };
}

export async function handleWorkerGitHubMerge(
    services: BackendRouteServices,
    request: Request,
    token: string,
    actor: BackendPrincipal,
    machines: BackendMachines,
    spaceId: string
): Promise<Response> {
    const { store, github, githubIssuer } = services;
    if (actor.kind !== 'worker') throw new BackendError('forbidden');
    if (!githubIssuer) throw new BackendError('forbidden');
    const body = await readParsedJson(request, mergeGitHubPullRequestSchema);
    const repository = body.repository.toLowerCase();
    const targetInput = {
        token,
        actor,
        machines,
        spaceId,
        chatId: body.chatId,
        folderId: body.folderId,
        repository,
        runId: executionHeaders(request).automationRunId,
    };

    const { currentWorker, clientActor, lease } = await store.db.write(async tx => {
        const target = await validateWorkerGitHubTarget(services, tx, targetInput);
        const lease = await github.authorizePullRequestMerge(
            tx,
            target.clientActor,
            spaceId,
            target.currentWorker.machineId,
            repository,
            body.grant
        );
        return { ...target, lease };
    });

    const merged = await mergeTeamPullRequest(
        github,
        githubIssuer,
        currentWorker,
        lease.authorization,
        { number: body.number, sha: body.sha, method: body.method },
        services.githubFetch,
        async () => {
            const latest = await store.db.read(tx => validateWorkerGitHubTarget(services, tx, targetInput));
            if (latest.clientActor.userId !== clientActor.userId) throw new BackendError('forbidden');
        }
    );

    return Response.json({ sha: merged.sha });
}

export async function handleWorkerGitHubMergeReadiness(
    services: BackendRouteServices,
    request: Request,
    token: string,
    actor: BackendPrincipal,
    machines: BackendMachines,
    spaceId: string
): Promise<Response> {
    const { store, github, githubIssuer } = services;
    if (actor.kind !== 'worker') throw new BackendError('forbidden');
    if (!githubIssuer) throw new BackendError('forbidden');
    const body = await readParsedJson(request, mergeReadinessSchema);
    const repository = body.repository.toLowerCase();
    const targetInput = {
        token,
        actor,
        machines,
        spaceId,
        chatId: body.chatId,
        folderId: body.folderId,
        repository,
        runId: executionHeaders(request).automationRunId,
    };

    const { currentWorker, clientActor, lease } = await store.db.write(async tx => {
        const target = await validateWorkerGitHubTarget(services, tx, targetInput);
        const lease = await github.authorizePullRequestMergeReadiness(
            tx,
            target.clientActor,
            spaceId,
            target.currentWorker.machineId,
            repository
        );
        return { ...target, lease };
    });

    const readiness = await readTeamPullRequestMergeReadiness(
        github,
        githubIssuer,
        currentWorker,
        lease.authorization,
        { number: body.number },
        services.githubFetch,
        async () => {
            const latest = await store.db.read(tx => validateWorkerGitHubTarget(services, tx, targetInput));
            if (latest.clientActor.userId !== clientActor.userId) throw new BackendError('forbidden');
        }
    );

    return Response.json(readiness);
}
