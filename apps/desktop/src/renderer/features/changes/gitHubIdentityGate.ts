import { type PlaceRef, type Transport, TransportError } from '../../daemon/transport';
import { NOT_WITH_TEAM, PUSH_CURRENT_ONLY, type TeamGitHubOperation } from './gitHubIdentityRules';

import type { GitPullRequestInfo, GitRemoteResult, ProjectId } from '@clowdy/protocol';

/** What a pull request made with the team's GitHub App says: the backend takes these fields as they are. */
export interface TeamPullRequest {
    title: string;
    body: string;
    head: string;
    base: string;
}

/**
 * How a move to GitHub runs. No gate: Git and `gh` on this computer, for a chat known to be local. `personal`: the same, for a chat of a Space on this
 * computer's own account, after `verify` confirmed again that the member signed in here owns the machine. `blocked`: nothing that would use this computer's
 * account runs, with the reason (`retry` when reading the routed chats again may lift it). `team`: Fetch, Push of the checked-out branch and pull requests go
 * to the backend, which runs them with the team's GitHub App; every other move to GitHub is refused.
 */
export type GitHubGate =
    | { kind: 'blocked'; reason: string; retry?: () => void }
    | { kind: 'personal'; verify: () => Promise<void> }
    | {
          kind: 'team';
          repository: string;
          /** Why an operation cannot run (no grant for it); absent for the ones the grant allows. */
          reasons: Partial<Record<TeamGitHubOperation, string>>;
          /** Asks the backend once. Rejects with the words to show; never retried and never run any other way. */
          execute: (operation: TeamGitHubOperation, pullRequest?: TeamPullRequest) => Promise<void>;
      };

/** Where a gate is resolved from: the window's routed chats, their selections and what the backend says of them now. */
export interface GitHubPolicy {
    /** The gate of the chat's own actions; undefined for a chat known to be local. */
    gateForChat(projectId: ProjectId, chatId: string): GitHubGate | undefined;
    /** Whether the chat works in the place. */
    chatUses(projectId: ProjectId, chatId: string, place: Pick<PlaceRef, 'folderId' | 'workspaceId'>): boolean;
    /** The chats that work in a place (a folder's places when `workspaceId` is `null`). */
    chatsAt(projectId: ProjectId, place: { folderId: string; workspaceId?: string | null }): string[];
    /** The gate when the routed chats are not known yet, or could not be read; undefined once they are. */
    unknown(): GitHubGate | undefined;
    /** The gate of a project not known yet to be local or linked to a Space; undefined once it is. */
    projectGate(projectId: ProjectId): GitHubGate | undefined;
}

let policy: GitHubPolicy | undefined;

/** Sets where gates come from. The window sets it once at start; a window without it (a test of another feature) runs everything natively. */
export function configureGitHubPolicy(next: GitHubPolicy | undefined): void {
    policy = next;
}

let issuer: string | undefined;

/**
 * Runs `work` as an action of a chat: a move to GitHub that `work` starts synchronously is gated by that chat alone, so one chat's selection never
 * authorizes another's action. A move with no issuing chat is gated by every chat that works in the place.
 */
export function withIssuingChat<T>(chatId: string | undefined, work: () => T): T {
    const before = issuer;
    issuer = chatId;
    try {
        return work();
    } finally {
        issuer = before;
    }
}

/** The chat whose action is running now, if any; a caller that goes on after an `await` takes it along with `withIssuingChat`. */
export function issuingChat(): string | undefined {
    return issuer;
}

/** Why a move to GitHub that the team identity does not run cannot run under the gate. */
export function gateReason(gate: GitHubGate): string | undefined {
    return gate.kind === 'blocked' ? gate.reason : gate.kind === 'team' ? NOT_WITH_TEAM : undefined;
}

/** The gate of one chat's own actions in a place it works in. */
export function gitHubGateForChat(
    projectId: ProjectId,
    chatId: string | undefined,
    place: Pick<PlaceRef, 'folderId' | 'workspaceId'>
): GitHubGate | undefined {
    if (!policy) return undefined;
    const unknown = policy.unknown();
    if (unknown) return unknown;
    if (chatId !== undefined && policy.chatUses(projectId, chatId, place)) return policy.gateForChat(projectId, chatId);
    return gitHubGateOf(projectId, place);
}

/**
 * The gate of a place with no issuing chat (a read shared by the chats of the place, an action that lost its chat): closed when any chat working there uses
 * another identity than this computer's, or is not known; this computer's Git and `gh` only when every chat there is local or on its own account.
 */
export function gitHubGateOf(
    projectId: ProjectId,
    place: { folderId: string; workspaceId?: string | null }
): GitHubGate | undefined {
    if (!policy) return undefined;
    const unknown = policy.unknown() ?? policy.projectGate(projectId);
    if (unknown) return unknown;
    const personal: GitHubGate[] = [];
    for (const chatId of policy.chatsAt(projectId, place)) {
        const gate = policy.gateForChat(projectId, chatId);
        if (!gate) continue;
        if (gate.kind === 'personal') {
            personal.push(gate);
            continue;
        }
        return {
            kind: 'blocked',
            reason: gateReason(gate) ?? NOT_WITH_TEAM,
            ...(gate.kind === 'blocked' && gate.retry && { retry: gate.retry }),
        };
    }
    if (personal.length === 0) return undefined;
    return {
        kind: 'personal',
        verify: async () => {
            for (const gate of personal) if (gate.kind === 'personal') await gate.verify();
        },
    };
}

/**
 * Why the pull requests and the GitHub access of a folder are not read with this computer's account now (a chat of a place of the folder uses another
 * identity, or is not known yet), or undefined when they may be.
 */
export function gitHubLookupBlock(
    projectId: ProjectId,
    folderId: string
): Extract<GitHubGate, { kind: 'blocked' }> | undefined {
    const gate = gitHubGateOf(projectId, { folderId, workspaceId: null });
    if (!gate || gate.kind === 'personal') return undefined;
    return gate.kind === 'blocked' ? gate : { kind: 'blocked', reason: NOT_WITH_TEAM };
}

/** The gate an action through the transport is held to: its issuing chat's when it is one in the place, else the place's. */
function actionGate(projectId: ProjectId, place: Pick<PlaceRef, 'folderId' | 'workspaceId'>) {
    return gitHubGateForChat(projectId, issuer, place);
}

const refuse = (reason: string) => Promise.reject(new TransportError(reason, 403));

/** Runs a credentialed action natively when the gate allows it: no gate, or this computer's account confirmed again just now. */
async function native<T>(gate: GitHubGate | undefined, run: () => Promise<T>): Promise<T> {
    if (!gate) return run();
    if (gate.kind === 'personal') {
        await gate.verify();
        return run();
    }
    return refuse(gateReason(gate) ?? NOT_WITH_TEAM);
}

type Guarded = Pick<
    Transport,
    | 'fetchGit'
    | 'pushGit'
    | 'pullGit'
    | 'syncGit'
    | 'updateGit'
    | 'publishGit'
    | 'createGitPullRequest'
    | 'getGitPullRequest'
    | 'getGitBranchPullRequests'
    | 'deleteGitBranch'
    | 'branchMergeGit'
    | 'getGitHubRepositoryAccess'
    | 'setGitHubRepositoryAccessMode'
    | 'getGitHubAccount'
    | 'cloneGit'
>;

/** What a place under a gate answers for its pull request: the app asks `gh` nothing, so it shows no pull request and offers none of `gh`'s. */
const NO_PULL_REQUEST_READ: GitPullRequestInfo = { isRepository: true, access: 'unsupported' };

/** A read that asks `gh` with this computer's account runs only for a place whose every chat is local or on that account. */
const readable = (gate: GitHubGate | undefined) => !gate || gate.kind === 'personal';

function guards(transport: Transport): Guarded {
    return {
        async fetchGit(projectId, place) {
            const gate = actionGate(projectId, place);
            if (gate?.kind !== 'team') return native(gate, () => transport.fetchGit(projectId, place));
            if (gate.reasons.fetch) return refuse(gate.reasons.fetch);
            await gate.execute('fetch');
            return { state: 'done', action: 'fetch' } satisfies GitRemoteResult;
        },
        async pushGit(projectId, place, target) {
            const gate = actionGate(projectId, place);
            if (gate?.kind !== 'team') return native(gate, () => transport.pushGit(projectId, place, target));
            if (gate.reasons.push) return refuse(gate.reasons.push);
            if (!target) return refuse(PUSH_CURRENT_ONLY);
            // The backend pushes the checkout's HEAD: only that branch, at the commit the person saw, goes.
            const status = await transport.getGitStatus(projectId, place);
            if (
                !status.isRepository ||
                status.head.kind !== 'branch' ||
                status.head.name !== target.branch ||
                status.head.commit !== target.commit
            )
                return refuse(PUSH_CURRENT_ONLY);
            await gate.execute('push');
            return { state: 'done', action: 'push' } satisfies GitRemoteResult;
        },
        pullGit: (projectId, place) => native(actionGate(projectId, place), () => transport.pullGit(projectId, place)),
        syncGit: (projectId, place, ...rest) =>
            native(actionGate(projectId, place), () => transport.syncGit(projectId, place, ...rest)),
        updateGit: (projectId, place, ...rest) =>
            native(actionGate(projectId, place), () => transport.updateGit(projectId, place, ...rest)),
        publishGit: (projectId, place, ...rest) =>
            native(actionGate(projectId, place), () => transport.publishGit(projectId, place, ...rest)),
        createGitPullRequest: (projectId, place, ...rest) =>
            native(actionGate(projectId, place), () => transport.createGitPullRequest(projectId, place, ...rest)),
        // Deleting a local branch stays local; deleting it on origin would use this computer's account.
        deleteGitBranch: (projectId, place, request) =>
            request.action === 'delete' && request.originCommit !== undefined
                ? native(actionGate(projectId, place), () => transport.deleteGitBranch(projectId, place, request))
                : transport.deleteGitBranch(projectId, place, request),
        // A preview, a merge and an abort stay local; the push of a merged branch goes to origin with this computer's account.
        branchMergeGit: (projectId, place, request) =>
            request.action === 'push'
                ? native(actionGate(projectId, place), () => transport.branchMergeGit(projectId, place, request))
                : transport.branchMergeGit(projectId, place, request),
        setGitHubRepositoryAccessMode: (projectId, place, ...rest) =>
            native(actionGate(projectId, place), () =>
                transport.setGitHubRepositoryAccessMode(projectId, place, ...rest)
            ),
        getGitPullRequest: (projectId, place) =>
            readable(gitHubGateOf(projectId, place))
                ? transport.getGitPullRequest(projectId, place)
                : Promise.resolve(structuredClone(NO_PULL_REQUEST_READ)),
        getGitBranchPullRequests: (projectId, folderId, branch) => {
            const gate = gitHubGateOf(projectId, { folderId, workspaceId: null });
            return readable(gate)
                ? transport.getGitBranchPullRequests(projectId, folderId, branch)
                : refuse((gate && gateReason(gate)) ?? NOT_WITH_TEAM);
        },
        getGitHubRepositoryAccess: (projectId, place) => {
            const gate = gitHubGateOf(projectId, place);
            return readable(gate)
                ? transport.getGitHubRepositoryAccess(projectId, place)
                : refuse((gate && gateReason(gate)) ?? NOT_WITH_TEAM);
        },
        // Not of a place: they wait only for the routed chats to be known.
        getGitHubAccount: () => {
            const gate = policy?.unknown();
            return gate ? refuse(gateReason(gate) ?? NOT_WITH_TEAM) : transport.getGitHubAccount();
        },
        cloneGit: (...args) => {
            const gate = policy?.unknown();
            return gate ? refuse(gateReason(gate) ?? NOT_WITH_TEAM) : transport.cloneGit(...args);
        },
    };
}

const guarded = new WeakMap<Transport, Transport>();

/**
 * The transport the window uses, with every move to GitHub checked against its gate first: a chat known to be local passes straight through; a gated one
 * never reaches this computer's Git or `gh` with the person's account.
 */
export function guardGitHubIdentity(transport: Transport): Transport {
    const known = guarded.get(transport);
    if (known) return known;
    const own = guards(transport) as Record<string, unknown>;
    // Keyed by the function, so a method replaced on the transport (a spy in a test) is bound afresh.
    const bound = new WeakMap<object, unknown>();
    const proxy = new Proxy(transport, {
        get(target, property) {
            if (typeof property === 'string' && property in own) return own[property];
            const value = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            let fn = bound.get(value);
            if (!fn) {
                fn = value.bind(target);
                bound.set(value, fn);
            }
            return fn;
        },
    });
    guarded.set(transport, proxy);
    return proxy;
}
