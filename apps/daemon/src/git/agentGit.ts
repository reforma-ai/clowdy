import { actingMember, isAutomationAccount } from '../actor';
import { type CarriedCommand, carryRefusal, parseGitInvocation } from '../cli/git-carry';
import { gitAnswer, gitRead } from '../domain/git';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { inheritedEnv } from '../process/env';
import { isGitHubComRemote, parseRemote } from './githubRemote';
import { pushBranchOf } from './pushBranch';
import { workingTreeRoot } from './state';

import type { OrganizationGitHub } from '../backend/worker/organizationGitHub';
import type { Place } from '../domain/places';
import type { GitHubGitTransport } from '../github/gitTransport';
import type { RepositoryModes } from '../github/repositoryModes';
import type { GitRemote } from './remote';

const HEADS = 'refs/heads/';

const DEVICE_GIT =
    'The GitHub connection of the Organization is not allowed for this here, so git uses the sign-in of this device';

/** What the agent's shell says of a git command it was about to run. All of it is data to judge: none of it is passed to git. */
export interface CarryRequest {
    args: string[];
    cwd: string;
    gitDir?: string;
    workTree?: string;
}

export type CarryResult =
    /** Not a command of the daemon's: the real git runs as it was typed. `note` says why, where that is not plain. */
    | { carried: false; note?: string }
    /** Done, in words for the agent. `conflicts` is a merge that waits to be finished. */
    | { carried: true; message: string; conflicts?: true };

const ONLY_ITS_CHECKOUT =
    "The Organization allows this repository only from the chat's own checkout, with one address for origin";

const operationOf = (command: CarriedCommand) => (command === 'push' ? 'push' : 'fetch');

/** The root of the checkout a folder is in, by its real path. */
export async function checkoutAt(folder: string): Promise<string | undefined> {
    const top = await gitAnswer(folder, ['rev-parse', '--show-toplevel']);

    return top ? await workingTreeRoot(top) : undefined;
}

/**
 * The network commands of an agent's git for a repository in App mode, run by the daemon through `GitRemote` and so through the App. The agent gets words back, never the
 * credential. A repository in native mode is left to the agent's own git.
 */
export class AgentGit {
    constructor(
        private readonly deps: {
            network: Pick<GitHubGitTransport, 'route'>;
            modes: Pick<RepositoryModes, 'read'>;
            remote: Pick<GitRemote, 'push' | 'pull' | 'fetch'>;
            organization?: Pick<OrganizationGitHub, 'accessTo' | 'isGranted'>;
            /** What GitHub says of the branch is asked again after it moved. */
            forget?: (place: Place) => Promise<unknown>;
        }
    ) {}

    /** Whether the GitHub connection of the chat's Organization does this command here. */
    async #isOrganizations(root: string, command: CarriedCommand): Promise<boolean> {
        const access = await this.deps.organization?.accessTo(root, operationOf(command));
        return access !== undefined;
    }

    /**
     * In a chat of automations, what its own git would do with the repositories of GitHub.com it may reach: those of the remotes of the repository it finds with `at`, and
     * those whose address is in the arguments. `granted`: the Organization allows this command in one of them, so it goes through the connection or not at all.
     */
    async #reached(
        command: CarriedCommand,
        cwd: string,
        args: string[],
        at: string[] = []
    ): Promise<'granted' | 'device' | undefined> {
        const { organization } = this.deps;
        if (!organization || !isAutomationAccount(actingMember())) return undefined;
        const remotes = await gitRead(cwd, [...at, 'remote', '-v']);
        // Not knowing is no reason to let it go out under the account of the device.
        if (!remotes.ok && remotes.reason === 'unavailable') throw unavailable('git did not answer');
        const words = [remotes.ok ? remotes.stdout : '', ...args];
        const addresses = new Set(words.flatMap(text => text.split(/\s+/)).filter(isGitHubComRemote));
        for (const address of addresses)
            if (await organization.isGranted(parseRemote(address)!, operationOf(command))) return 'granted';
        return addresses.size > 0 ? 'device' : undefined;
    }

    /** Whether the checkout's `origin` is reached through the App. A remote whose addresses do not agree is not, and gets no credential of the App. */
    async usesApp(root: string): Promise<boolean> {
        try {
            const route = await this.deps.network.route({ cwd: root, remote: 'origin' }, inheritedEnv(), false);

            return route !== undefined && this.deps.modes.read(route.owner, route.name) === 'app';
        } catch (error) {
            if (error instanceof CommandError && error.code === 'conflict') return false;
            throw error;
        }
    }

    /** `placeOf` gives the place of a checkout the agent may work in, or nothing. */
    async carry(request: CarryRequest, placeOf: (root: string) => Place | undefined): Promise<CarryResult> {
        const asked = parseGitInvocation(request.args, request.cwd, request);

        if (!asked) return { carried: false };

        const { command } = asked;

        if (asked.gitDir !== undefined) {
            // The repository is not the one of the folder, so only its address says whose way it goes.
            const at = ['--git-dir', asked.gitDir];
            const address = await gitAnswer(asked.cwd, [...at, 'remote', 'get-url', 'origin']);
            const repo = address && isGitHubComRemote(address) ? parseRemote(address) : undefined;
            const isApp = repo !== undefined && this.deps.modes.read(repo.owner, repo.name) === 'app';
            if (!isApp && (await this.#reached(command, asked.cwd, request.args, at)) !== 'granted')
                return { carried: false };
            throw invalid(carryRefusal(command, 'A repository named by --git-dir or GIT_DIR is not supported'));
        }

        const root = await checkoutAt(asked.cwd);
        const head = root && (await gitAnswer(root, ['symbolic-ref', '--quiet', 'HEAD']));
        const branch = head?.startsWith(HEADS) ? head.slice(HEADS.length) : undefined;
        // The worktree of a pull request: what it pushes goes to the branch of that, whoever's access is used.
        const destination = root && branch && command === 'push' ? await pushBranchOf(root, branch) : undefined;
        const isToPullRequest =
            destination !== undefined && [undefined, 'HEAD', branch, destination].includes(asked.branch);
        if (isToPullRequest && asked.unsupported !== undefined)
            throw invalid(
                `${asked.unsupported.replace(/\s+/g, ' ').slice(0, 200)} is not supported. Type plain "git push": it adds your commits to ${destination}, the branch of the pull request, and never by force`
            );

        if (
            !root ||
            (!isToPullRequest && !(await this.#isOrganizations(root, command)) && !(await this.usesApp(root)))
        ) {
            // Another checkout of a repository of the Organization, a bare one too, must not go out under the account of the device.
            const reached = await this.#reached(command, asked.cwd, request.args);
            if (reached === 'granted') throw invalid(carryRefusal(command, ONLY_ITS_CHECKOUT));
            return { carried: false, ...(reached === 'device' && { note: DEVICE_GIT }) };
        }
        if (asked.unsupported !== undefined)
            throw invalid(carryRefusal(command, `${asked.unsupported} is not supported`));

        const place = placeOf(root);

        if (!place)
            throw invalid(carryRefusal(command, "This checkout is not the chat's own or a folder of its Space"));

        if (!isToPullRequest && asked.branch !== undefined && asked.branch !== 'HEAD' && asked.branch !== branch)
            throw invalid(
                carryRefusal(command, `${asked.branch} is not the current branch${branch ? ` (${branch})` : ''}`)
            );

        await this.#onlyOrigin(root, command, branch);
        if (command === 'pull') await this.#onlyMerge(root, branch, asked.overrules ?? []);

        try {
            return { carried: true, ...(await this.#run(place, command, branch)) };
        } finally {
            await this.deps.forget?.(place).catch(() => undefined);
        }
    }

    /** Git would go to another remote when the branch or the repository is set to: going to `origin` instead would be a surprise. */
    async #onlyOrigin(root: string, command: CarriedCommand, branch: string | undefined): Promise<void> {
        const keys = [
            ...(command === 'push' ? [`branch.${branch}.pushRemote`, 'remote.pushDefault'] : []),
            `branch.${branch}.remote`,
        ];

        for (const key of keys) {
            const remote = await gitAnswer(root, ['config', '--get', key]);
            if (remote === undefined) continue;
            if (remote !== 'origin') throw invalid(carryRefusal(command, `The remote ${remote} is not supported`));
            return;
        }
    }

    /** The daemon's pull merges, and goes forward where it can. A setting that asks for another history is not passed over: the agent is told how to have it. */
    async #onlyMerge(root: string, branch: string | undefined, overrules: string[]): Promise<void> {
        const set = async (keys: string[]) => {
            for (const key of keys) {
                const value = await gitAnswer(root, ['config', '--get', key]);
                if (value !== undefined) return { key, value: value.trim().toLowerCase() };
            }
            return undefined;
        };
        const isOff = (value: string) => ['false', 'no', 'off', '0'].includes(value);
        const rebase = overrules.includes('rebase') ? undefined : await set([`branch.${branch}.rebase`, 'pull.rebase']);

        if (rebase && !isOff(rebase.value))
            throw invalid(carryRefusal('pull', `${rebase.key}=${rebase.value} is not supported`));

        const ff = overrules.includes('ff') ? undefined : await set(['pull.ff']);

        if (ff && (ff.value === 'only' || isOff(ff.value)))
            throw invalid(
                carryRefusal(
                    'pull',
                    `pull.ff=${ff.value} is not supported: run git fetch, then git merge ${ff.value === 'only' ? '--ff-only' : '--no-ff'} @{upstream}`
                )
            );
    }

    async #run(
        place: Place,
        command: CarriedCommand,
        branch: string | undefined
    ): Promise<{ message: string; conflicts?: true }> {
        const { remote } = this.deps;

        if (command === 'fetch') {
            await remote.fetch(place);
            return { message: 'Fetched origin' };
        }

        if (command === 'push') {
            const commit = branch && (await gitAnswer(place.path, ['rev-parse', '--verify', '--quiet', 'HEAD']));
            // The commit that is there now, on this branch: another command of the agent's may switch while this waits.
            const pushed = await remote.push(place, branch && commit ? { branch, commit } : undefined);
            const destination = await pushBranchOf(place.path, branch!);
            if (destination) return { message: `Pushed to ${destination}, the branch of the pull request` };
            const isNew = pushed.state === 'done' && pushed.published;
            return { message: `Pushed ${branch} to origin/${branch}${isNew ? ' and set it as the upstream' : ''}` };
        }

        const pulled = await remote.pull(place);

        if (pulled.state === 'conflicts') {
            const files = `${pulled.conflicts} ${pulled.conflicts === 1 ? 'file' : 'files'}`;
            return {
                conflicts: true,
                message: `Merging origin/${branch} stopped with conflicts in ${files}. Resolve them and commit, or run git merge --abort`,
            };
        }
        if (!pulled.pulled) return { message: `Already up to date with origin/${branch}` };
        const commits = `${pulled.pulled} ${pulled.pulled === 1 ? 'commit' : 'commits'}`;
        return { message: `${pulled.merged ? 'Merged' : 'Fast-forwarded to'} ${commits} from origin/${branch}` };
    }
}

/** Why the daemon opens no pull request here: the agent's own programs are signed in to the host, or nothing is. */
export async function nativePullRequestHint(
    root: string,
    what: 'create' | 'comment' | 'merge' | 'list' = 'create'
): Promise<CommandError> {
    const address = await gitAnswer(root, ['remote', 'get-url', 'origin']);
    const isGitHub = address !== undefined && isGitHubComRemote(address);

    const access = isAutomationAccount(actingMember())
        ? 'The GitHub connection of the Organization is not allowed for this here, and the device does not use the Clowdy GitHub App for this repository'
        : 'This repository does not use the Clowdy GitHub App';
    const verb = { create: 'Open it', comment: 'Comment', merge: 'Merge it', list: 'List them' }[what];
    const glab = what === 'comment' ? 'note' : what;

    return conflict(
        `${access}. ${verb} with ${isGitHub ? `gh pr ${what}` : `the command line of its host (gh pr ${what}, glab mr ${glab})`}`
    );
}
