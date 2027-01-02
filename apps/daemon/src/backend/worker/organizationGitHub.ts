import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';

import { actingChat, actingMember, isAutomationAccount } from '../../actor';
import { automationRunOfChat, getAutomationRun, reportedChatOf } from '../../db/automationRuns';
import { getChat } from '../../db/chats';
import { gitAnswer } from '../../domain/git';
import { CommandError, conflict, unauthorized, unavailable } from '../../errors';
import { GitHubGitTransport } from '../../github/gitTransport';
import { inheritedEnv } from '../../process/env';
import { type BackendTaskLink, backendFetch, backendLinkOf, workerStoreFor } from '../client';
import { BackendError } from '../errors';

import type { BackendGitHubGrant, BackendGitHubOperation, GitHubRepo } from '@clowdy/protocol';
import type { ChatOwner } from '../../actor';
import type { ListedPullRequest, ListPullRequestsInput, OpenPullRequestInput } from '../../git/gitHubPullRequests';
import type { GitHubPullRequestMergeMethod } from '../../git/mergePullRequest';
import type { GitNetwork, GitNetworkKind, GitNetworkTarget } from '../../github/gitTransport';
import type { RunResult } from '../../process/run';
import type { Store } from '../../store';
import type { BackendExecution } from '../client';
import type { EphemeralGitScope } from '../githubChannel';
import type { GitHubRefusalReason } from '../githubRefusal';

/** How long what an Organization allows is kept. Cloud looks again at every operation, so this only decides who is asked. */
const GRANTS_KEEP_MS = 10_000;
const READ_TIMEOUT_MS = 15_000;
/** Longer than Cloud lets an operation take, so its answer is heard. */
const OPERATION_TIMEOUT_MS = 240_000;

/** An operation an automation chat may do with the GitHub connection of its Organization. */
export interface OrganizationAccess {
    link: BackendTaskLink;
    /** `chatId` is the one Cloud knows the work by, which for a thread is a chat above it. */
    execution: BackendExecution & { chatId: string; ownerUserId: string };
    folderId: string;
    repo: Pick<GitHubRepo, 'owner' | 'name'>;
    grant: BackendGitHubGrant;
}

interface Waiting {
    scope: Pick<EphemeralGitScope, 'backendId' | 'machineId' | 'spaceId' | 'chatId' | 'folderId' | 'actorUserId'> & {
        repository: string;
        operation: string;
    };
    run: (token: string) => Promise<void>;
}

type Outcome<T> = { value: T } | { error: unknown };

const slugOf = ({ owner, name }: Pick<GitHubRepo, 'owner' | 'name'>) => `${owner}/${name}`.toLowerCase();

/** What git says when the server did not take the sign-in it was given: the access was withdrawn, or has ended, in the middle. */
const SIGN_IN_REFUSED =
    /could not read (?:Username|Password)|Authentication failed|The requested URL returned error: 40[13]|Invalid username or (?:password|token)/i;

const commonDirOf = async (folder: string): Promise<string | undefined> => {
    const dir = await gitAnswer(folder, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return dir && (await realpath(dir).catch(() => undefined));
};

/**
 * GitHub for the chats of the Automations account, through the connection of their Organization and without a person signed in on this device. Everything else, and every
 * repository the Organization does not allow, goes the way of the device as before.
 *
 * For its Git the device asks Cloud at the moment of the operation. The token comes over the channel that carries all such tokens (`EphemeralGitReceiver`), to the one operation
 * that waits for it, and Cloud takes it back when that has ended. Pull requests Cloud does itself. When an allowed repository is refused nothing else is tried: the device's own
 * account would stand behind work that is not its own.
 */
export class OrganizationGitHub implements GitNetwork {
    private readonly waiting = new Map<string, Waiting>();
    private readonly grants = new Map<string, { at: number; grants: BackendGitHubGrant[] }>();

    constructor(
        private readonly deps: {
            dataDir: string;
            store: Store;
            /** The way of the device. */
            device: GitNetwork & Pick<GitHubGitTransport, 'route'>;
            directory: string;
            /** Tests only, as in `GitHubGitTransport`. */
            server?: string;
        }
    ) {}

    /** Where a remote goes, which is the same whoever's access it is. */
    route(target: GitNetworkTarget, env: Record<string, string>, validateAppBinding?: boolean) {
        return this.deps.device.route(target, env, validateAppBinding);
    }

    /**
     * The access of the chat the agent at work is in to the repository of `folder`, when the Organization allows `operation` there. Nothing when it does not, and for every other
     * chat: the device's own way is then the one to take. It fails when Cloud refuses to say.
     */
    async accessTo(folder: string, operation: BackendGitHubOperation): Promise<OrganizationAccess | undefined> {
        const access = await this.grantOf(folder);
        return access?.grant.operations.includes(operation) ? access : undefined;
    }

    /** The chat of the Automations account that works now, with the Space its Organization allows things in. */
    private working(): { owner: ChatOwner; chatId: string; link: BackendTaskLink } | undefined {
        const { dataDir, store } = this.deps;
        const owner = actingMember();
        const chatId = actingChat();
        if (!isAutomationAccount(owner) || !chatId) return undefined;
        const chat = getChat(store.db, chatId);
        const link = chat && backendLinkOf(dataDir, chat.projectId);
        if (!link || link.backendId !== owner.backendId || link.spaceId !== owner.spaceId) return undefined;
        return { owner, chatId, link };
    }

    /** Whether the Organization allows `operation` in this repository where the chat works, whatever checkout it is reached from. */
    async isGranted(repo: Pick<GitHubRepo, 'owner' | 'name'>, operation: BackendGitHubOperation): Promise<boolean> {
        const at = this.working();
        if (!at) return false;
        const grants = await this.grantsOf(at.link, at.chatId);
        return grants.some(
            ({ repository, operations }) => repository.toLowerCase() === slugOf(repo) && operations.includes(operation)
        );
    }

    /** The same whatever the Organization allows there. */
    async grantOf(folder: string): Promise<OrganizationAccess | undefined> {
        const at = this.working();
        if (!at) return undefined;
        const { owner, chatId, link } = at;
        const route = await this.route({ cwd: folder, remote: 'origin' }, inheritedEnv(), false).catch(error => {
            // A remote of several addresses gets no credential of ours.
            if (error instanceof CommandError && error.code === 'conflict') return undefined;
            throw error;
        });
        if (!route) return undefined;
        const grants = await this.grantsOf(link, chatId);
        const grant = grants.find(({ repository }) => repository.toLowerCase() === slugOf(route));
        const folderId = grant && (await this.folderOf(link, folder));
        if (!grant || !folderId) return undefined;
        return {
            link,
            execution: { ...reportedChatOf(this.deps.store.db, chatId), ownerUserId: owner.userId },
            folderId,
            repo: { owner: route.owner, name: route.name },
            grant,
        };
    }

    /** The folder of the Space whose repository this is a checkout of. */
    private async folderOf(link: BackendTaskLink, folder: string): Promise<string | undefined> {
        const common = await commonDirOf(folder);
        if (!common) return undefined;
        for (const { folderId, rootPath } of workerStoreFor(this.deps.dataDir).folderLinks(
            link.backendId!,
            link.spaceId
        ))
            if ((await commonDirOf(rootPath)) === common) return folderId;
        return undefined;
    }

    private async grantsOf(link: BackendTaskLink, chatId: string): Promise<BackendGitHubGrant[]> {
        const key = `${link.backendId}\0${link.spaceId}`;
        const kept = this.grants.get(key);
        if (kept && Date.now() - kept.at < GRANTS_KEEP_MS) return kept.grants;
        try {
            // One that allows nothing was turned off, and is as none.
            const grants = (await this.ask<BackendGitHubGrant[]>(link, {}, 'GET', '/github')).filter(
                ({ operations }) => operations.length > 0
            );
            this.grants.set(key, { at: Date.now(), grants });
            return grants;
        } catch (error) {
            if (!(error instanceof CommandError) || error.code !== 'unavailable') throw error;
            // Without Cloud there is no access of the Organization. What it allowed last says whose way it is, and the operation then says that Cloud is away.
            if (kept) return kept.grants;
            // Nothing is known since the daemon started, and the account of this device may stand in unless the run was told to use the Organization's. A run whose folder has no
            // repository was told nothing.
            const { db } = this.deps.store;
            const runId = automationRunOfChat(db, chatId);
            const run = runId && getAutomationRun(db, runId);
            if (run && run.git !== 'organization') return [];
            throw error;
        }
    }

    async run<T>(
        target: GitNetworkTarget,
        kind: GitNetworkKind,
        env: Record<string, string>,
        git: (config: string[], env: Record<string, string>, remote: string) => Promise<T>
    ): Promise<T> {
        const operation = kind === 'write' ? 'push' : 'fetch';
        if (!('remote' in target) || target.remote !== 'origin') return this.deps.device.run(target, kind, env, git);
        const access = await this.accessTo(target.cwd, operation);
        if (!access) return this.deps.device.run(target, kind, env, git);

        const refused = async (): Promise<never> => {
            throw unauthorized('The GitHub connection of the Organization is for one repository');
        };
        const transport = new GitHubGitTransport({
            team: true,
            modes: { read: () => 'app', write: () => {} },
            tokens: {
                withAccountToken: refused,
                checkRepository: refused,
                withRepositoryToken: (owner, name, use) =>
                    slugOf({ owner, name }) === slugOf(access.repo)
                        ? this.withToken(access, operation, use, target.branch)
                        : refused(),
            },
            directory: this.deps.directory,
            ...(this.deps.server && { server: this.deps.server }),
        });
        return transport.run(target, kind, env, async (...given) => {
            const result = await git(...given);
            const { code, stderr } = result as Partial<RunResult>;
            if (code !== 0 && typeof stderr === 'string' && SIGN_IN_REFUSED.test(stderr))
                throw conflict(
                    `GitHub did not take the access of the Organization to ${slugOf(access.repo)}. It may have been withdrawn or have ended in the middle. Run the command again`
                );
            return result;
        });
    }

    /** Asks Cloud for the access and does `use` with it when it comes. Cloud takes it back before it answers. */
    private async withToken<T>(
        access: OrganizationAccess,
        operation: 'fetch' | 'push',
        use: (token: string) => Promise<T>,
        branch?: string
    ): Promise<T> {
        const { link, execution, folderId, repo } = access;
        const id = randomUUID();
        let work: Promise<Outcome<T>> | undefined;
        this.waiting.set(id, {
            scope: {
                backendId: link.backendId!,
                machineId: link.machineId!,
                spaceId: link.spaceId,
                chatId: execution.chatId,
                folderId,
                actorUserId: execution.ownerUserId,
                repository: slugOf(repo),
                operation,
            },
            run: async token => {
                work = use(token).then(
                    value => ({ value }),
                    error => ({ error })
                );
                await work;
            },
        });
        let failure: unknown;
        try {
            await this.askFor(access, '/github/git', { operation, request: id, ...(branch && { branch }) });
        } catch (error) {
            failure = error;
        } finally {
            this.waiting.delete(id);
        }
        // What git did counts, also when the way back to Cloud broke.
        const outcome = await (work as Promise<Outcome<T>> | undefined);
        if (!outcome) throw failure ?? unavailable('The access to GitHub did not reach this device. Try again');
        if ('error' in outcome) throw outcome.error;
        return outcome.value;
    }

    /** The operation that waits for what Cloud sent. It is given once, and only for exactly what was asked. */
    resolve({ request, ...scope }: EphemeralGitScope): (token: string) => Promise<void> {
        const waiting = request === undefined ? undefined : this.waiting.get(request);
        if (
            !waiting ||
            Object.entries(waiting.scope).some(
                ([key, value]) =>
                    (key === 'repository' ? scope.repository.toLowerCase() : scope[key as keyof typeof scope]) !== value
            )
        )
            throw new BackendError('forbidden');
        this.waiting.delete(request!);
        return waiting.run;
    }

    open(access: OrganizationAccess, pull: OpenPullRequestInput): Promise<{ url: string; base: string }> {
        return this.askFor(access, '/github/pull-requests', { action: { open: pull } });
    }

    async list(access: OrganizationAccess, list: ListPullRequestsInput): Promise<ListedPullRequest[]> {
        const answer = await this.askFor<{ pullRequests: ListedPullRequest[] }>(access, '/github/pull-requests', {
            action: { list },
        });
        return answer.pullRequests;
    }

    read(
        access: OrganizationAccess,
        number: number
    ): Promise<{ state: string; merged: boolean; sha: string; url: string }> {
        return this.askFor(access, '/github/pull-requests', { action: { read: { number } } });
    }

    comment(access: OrganizationAccess, comment: { number: number; body: string }): Promise<{ url: string }> {
        return this.askFor(access, '/github/pull-requests', { action: { comment } });
    }

    merge(
        access: OrganizationAccess,
        merge: { number: number; sha: string; method: GitHubPullRequestMergeMethod }
    ): Promise<{ sha: string }> {
        const { installationId, repositoryId, revision } = access.grant;
        return this.askFor(access, '/github/merge', { ...merge, grant: { installationId, repositoryId, revision } });
    }

    /** Cloud acts only for a chat it knows, so one it has not heard of is told to it first. */
    private async askFor<T>(access: OrganizationAccess, path: string, body: Record<string, unknown>): Promise<T> {
        const { link, execution, folderId, repo } = access;
        const payload = { chatId: execution.chatId, folderId, repository: `${repo.owner}/${repo.name}`, ...body };
        const ask = () => this.ask<T>(link, execution, 'POST', path, payload);
        try {
            return await ask();
        } catch (error) {
            const isUnknown =
                error instanceof CommandError &&
                (error.code === 'not_found' || reasonOf(error) === ('unknown_chat' satisfies GitHubRefusalReason));
            if (!isUnknown) throw error;
            await this.ask(link, execution, 'PUT', `/machine-chats/${encodeURIComponent(execution.chatId)}`, {
                projectId: link.projectId,
            });
            return ask();
        }
    }

    private ask<T>(
        link: BackendTaskLink,
        execution: BackendExecution,
        method: 'GET' | 'PUT' | 'POST',
        path: string,
        body?: unknown
    ): Promise<T> {
        return backendFetch<T>(link, `/v1/spaces/${encodeURIComponent(link.spaceId)}${path}`, execution, {
            method,
            contentType: 'application/json',
            payload: body === undefined ? undefined : JSON.stringify(body),
            timeoutMs: method === 'POST' ? OPERATION_TIMEOUT_MS : READ_TIMEOUT_MS,
            unreachable:
                method === 'POST'
                    ? 'Clowdy Cloud did not answer, and the GitHub connection of the Organization works only through it. Look at what was done before you try again'
                    : 'Clowdy Cloud did not say whether the GitHub connection of the Organization is for this repository, and nothing else is used in its place. Try again later',
        });
    }
}

const reasonOf = (error: CommandError) => (error.details as { reason?: unknown } | undefined)?.reason;
