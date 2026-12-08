import { observable, runInAction } from 'mobx';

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
 * How a place reaches GitHub when its open chat is a chat of a Space with a GitHub repository. No gate: Git and `gh` on this computer, as for any local chat.
 * `blocked`: nothing that would use this computer's GitHub account runs, with the reason. `team`: Fetch, Push of the checked-out branch and pull requests go to the
 * backend, which runs them with the team's GitHub App; every other move to GitHub is refused.
 */
export type GitHubGate =
    | { kind: 'blocked'; reason: string }
    | {
          kind: 'team';
          repository: string;
          /** Why an operation cannot run (no grant for it); absent for the ones the grant allows. */
          reasons: Partial<Record<TeamGitHubOperation, string>>;
          /** Asks the backend once. Rejects with the words to show; never retried and never run any other way. */
          execute: (operation: TeamGitHubOperation, pullRequest?: TeamPullRequest) => Promise<void>;
      };

const gates = observable.map<string, GitHubGate>({}, { deep: false });

const keyOf = (projectId: ProjectId, place: Pick<PlaceRef, 'folderId' | 'workspaceId'>) =>
    `${projectId}\u0000${place.folderId}\u0000${place.workspaceId ?? ''}`;

export function gitHubGateOf(
    projectId: ProjectId,
    place: Pick<PlaceRef, 'folderId' | 'workspaceId'>
): GitHubGate | undefined {
    return gates.get(keyOf(projectId, place));
}

/** Sets how the place reaches GitHub; undefined puts it back on this computer's Git and `gh`. */
export function setGitHubGate(
    projectId: ProjectId,
    place: Pick<PlaceRef, 'folderId' | 'workspaceId'>,
    gate: GitHubGate | undefined
): void {
    runInAction(() => {
        if (gate) gates.set(keyOf(projectId, place), gate);
        else gates.delete(keyOf(projectId, place));
    });
}

/** The gate of any place of a folder: a read by folder alone (a branch's pull request history) is gated when any of its places is. */
function folderGate(projectId: ProjectId, folderId: string): GitHubGate | undefined {
    const prefix = `${projectId}\u0000${folderId}\u0000`;
    for (const [key, gate] of gates) if (key.startsWith(prefix)) return gate;
    return undefined;
}

/** For tests: forgets every gate. */
export function clearGitHubGates(): void {
    runInAction(() => gates.clear());
}

/** Why a move to GitHub that the team identity does not run cannot run under the gate. */
export function gateReason(gate: GitHubGate): string {
    return gate.kind === 'blocked' ? gate.reason : NOT_WITH_TEAM;
}

const refuse = (gate: GitHubGate, reason = gateReason(gate)) => Promise.reject(new TransportError(reason, 403));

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
    | 'getGitHubRepositoryAccess'
    | 'setGitHubRepositoryAccessMode'
>;

/** What a place under a gate answers for its pull request: the app asks `gh` nothing, so it shows no pull request and offers none of `gh`'s. */
const NO_PULL_REQUEST_READ: GitPullRequestInfo = { isRepository: true, access: 'unsupported' };

function guards(transport: Transport): Guarded {
    return {
        async fetchGit(projectId, place) {
            const gate = gitHubGateOf(projectId, place);
            if (!gate) return transport.fetchGit(projectId, place);
            if (gate.kind === 'blocked') return refuse(gate);
            if (gate.reasons.fetch) return refuse(gate, gate.reasons.fetch);
            await gate.execute('fetch');
            return { state: 'done', action: 'fetch' } satisfies GitRemoteResult;
        },
        async pushGit(projectId, place, target) {
            const gate = gitHubGateOf(projectId, place);
            if (!gate) return transport.pushGit(projectId, place, target);
            if (gate.kind === 'blocked') return refuse(gate);
            if (gate.reasons.push) return refuse(gate, gate.reasons.push);
            if (!target) return refuse(gate, PUSH_CURRENT_ONLY);
            // The backend pushes the checkout's HEAD: only that branch, at the commit the person saw, goes.
            const status = await transport.getGitStatus(projectId, place);
            if (
                !status.isRepository ||
                status.head.kind !== 'branch' ||
                status.head.name !== target.branch ||
                status.head.commit !== target.commit
            )
                return refuse(gate, PUSH_CURRENT_ONLY);
            await gate.execute('push');
            return { state: 'done', action: 'push' } satisfies GitRemoteResult;
        },
        pullGit: (projectId, place) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.pullGit(projectId, place);
        },
        syncGit: (projectId, place, ...rest) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.syncGit(projectId, place, ...rest);
        },
        updateGit: (projectId, place, ...rest) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.updateGit(projectId, place, ...rest);
        },
        publishGit: (projectId, place, ...rest) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.publishGit(projectId, place, ...rest);
        },
        createGitPullRequest: (projectId, place, ...rest) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.createGitPullRequest(projectId, place, ...rest);
        },
        getGitPullRequest: (projectId, place) =>
            gitHubGateOf(projectId, place)
                ? Promise.resolve(structuredClone(NO_PULL_REQUEST_READ))
                : transport.getGitPullRequest(projectId, place),
        getGitBranchPullRequests: (projectId, folderId, branch) => {
            const gate = folderGate(projectId, folderId);
            return gate ? refuse(gate) : transport.getGitBranchPullRequests(projectId, folderId, branch);
        },
        // Deleting a local branch stays local; deleting it on origin would use this computer's account.
        deleteGitBranch: (projectId, place, request) => {
            const gate = gitHubGateOf(projectId, place);
            return gate && request.action === 'delete' && request.originCommit !== undefined
                ? refuse(gate)
                : transport.deleteGitBranch(projectId, place, request);
        },
        getGitHubRepositoryAccess: (projectId, place) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.getGitHubRepositoryAccess(projectId, place);
        },
        setGitHubRepositoryAccessMode: (projectId, place, ...rest) => {
            const gate = gitHubGateOf(projectId, place);
            return gate ? refuse(gate) : transport.setGitHubRepositoryAccessMode(projectId, place, ...rest);
        },
    };
}

const guarded = new WeakMap<Transport, Transport>();

/**
 * The transport the window uses, with every move to GitHub of a place checked against its gate first: a place with none passes straight through, so a local
 * chat works as before; a gated place never reaches this computer's Git or `gh` with the person's account.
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
