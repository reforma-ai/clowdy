import {
    createFixtureData,
    withFixtureBrowser,
    withFixtureLastRun,
    withFixtureWorkspace,
    withFixtureWorktrees,
} from './fixtureData';
import { FIXTURE_BRANCH_SCRIPTS } from './fixtureGitBranches';
import { FIXTURE_CLONE_SCRIPTS } from './fixtureGitClone';
import { FIXTURE_GITHUB_INSTALL_SCRIPTS, FIXTURE_GITHUB_SIGNIN_SCRIPTS } from './fixtureGitHubSetup';
import { FIXTURE_GITHUB_SCRIPTS, FIXTURE_PUBLISH_SCRIPTS } from './fixtureGitPublish';
import { FIXTURE_REMOTE_SCRIPTS } from './fixtureGitRemote';
import { fixtureServersOptions } from './fixtureServers';
import { FixtureTransport } from './fixtureTransport';

import type { FixturePullRequestScript } from './fixtureData';
import type { FixtureBranchScript } from './fixtureGitBranches';
import type { FixtureCloneScript } from './fixtureGitClone';
import type { FixtureGitHubInstallScript, FixtureGitHubSignInScript } from './fixtureGitHubSetup';
import type { FixtureGitHubScript, FixturePublishScript } from './fixtureGitPublish';
import type { FixtureRemoteScript } from './fixtureGitRemote';
import type {
    FixtureCommitScript,
    FixtureDiscardScript,
    FixtureInitScript,
    FixtureMessageScript,
} from './fixtureGitWrites';
import type { FixtureServersOptions } from './fixtureServers';

/*
 * The fixture daemon as the page's address asks for it. Only the dev server and the tests load this module (`createTransport` imports it on demand in
 * development), so a packaged app carries none of the fixtures.
 */

export interface FixtureOptions {
    timeline: boolean;
    worktree?: true;
    worktrees?: true;
    browser?: true;
    clean?: true;
    base?: true;
    commit?: FixtureCommitScript;
    message?: FixtureMessageScript;
    discard?: Exclude<FixtureDiscardScript, 'ok'>;
    init?: Exclude<FixtureInitScript, 'ok'>;
    publish?: Exclude<FixturePublishScript, 'ok'>;
    github?: Exclude<FixtureGitHubScript, 'ready'>;
    install?: FixtureGitHubInstallScript;
    signin?: FixtureGitHubSignInScript;
    remote?: FixtureRemoteScript;
    pr?: FixturePullRequestScript;
    branches?: FixtureBranchScript[];
    clone?: FixtureCloneScript;
    servers?: FixtureServersOptions;
}

/** The words the page's `&pr=` switch knows: what `GET git/pull-request` says of the fixture's worktree. */
const PULL_REQUEST_SCRIPTS = [
    'none',
    'open',
    'draft',
    'merged',
    'closed',
    'not_signed_in',
    'no_remote',
    'unavailable',
] as const satisfies readonly FixturePullRequestScript[];

/** The value of a switch of the page's address when it is one of the words the switch knows. */
const oneOf = <T extends string>(value: string | null, words: readonly T[]): T | undefined =>
    words.find(word => word === value);

export function fixtureOptions(search: string): FixtureOptions {
    const params = new URLSearchParams(search);
    const commit = oneOf(params.get('commit'), ['signing', 'hook', 'slow'] as const);
    const message = oneOf(params.get('message'), ['failed', 'slow'] as const);
    const discard = oneOf(params.get('discard'), ['slow', 'refused', 'hook'] as const);
    const init = oneOf(params.get('init'), ['slow', 'failed'] as const);
    const publish = oneOf(params.get('publish'), FIXTURE_PUBLISH_SCRIPTS);
    const github = oneOf(params.get('github'), FIXTURE_GITHUB_SCRIPTS);
    const install = oneOf(params.get('install'), FIXTURE_GITHUB_INSTALL_SCRIPTS);
    const signin = oneOf(params.get('signin'), FIXTURE_GITHUB_SIGNIN_SCRIPTS);
    const remote = oneOf(params.get('remote'), FIXTURE_REMOTE_SCRIPTS);
    const clone = oneOf(params.get('clone'), FIXTURE_CLONE_SCRIPTS);
    const pr = oneOf(params.get('pr'), PULL_REQUEST_SCRIPTS);
    const branches = (params.get('branches') ?? '')
        .split(',')
        .flatMap(word => oneOf(word.trim(), FIXTURE_BRANCH_SCRIPTS) ?? []);

    return {
        timeline: params.get('fixtures') !== 'static',
        ...(params.has('worktree') && { worktree: true as const }),
        ...(params.has('worktrees') && { worktrees: true as const }),
        ...(params.has('browser') && { browser: true as const }),
        ...(params.has('clean') && { clean: true as const }),
        ...(params.has('base') && { base: true as const }),
        ...(commit && { commit }),
        ...(message && { message }),
        ...(discard && { discard }),
        ...(init && { init }),
        ...(publish && { publish }),
        ...(github && { github }),
        ...(install && { install }),
        ...(signin && { signin }),
        ...(remote && { remote }),
        ...(pr && { pr }),
        ...(branches.length > 0 && { branches }),
        ...(clone && { clone }),
        ...(params.has('servers') && { servers: fixtureServersOptions(params.get('servers') ?? '') }),
    };
}

/** The fixture daemon, with the data and the scripted answers `options` asks for. */
export function createFixtureTransport(options: FixtureOptions): FixtureTransport {
    const {
        timeline,
        commit,
        message,
        discard,
        init,
        publish,
        github,
        install,
        signin,
        remote,
        pr,
        branches,
        clean,
        base,
        clone,
        servers,
    } = options;
    const fixtures = options.worktrees
        ? withFixtureWorktrees(createFixtureData())
        : options.worktree
          ? withFixtureLastRun(withFixtureWorkspace(createFixtureData()))
          : createFixtureData();
    const data = options.browser ? withFixtureBrowser(fixtures) : fixtures;

    // The worktree's branch is the branch the work is compared with, which is where a commit goes straight to the base.
    if (base) for (const chat of data.chats) if (chat.workspace) chat.workspace.branch = 'main';

    // What GitHub says of the worktree's branch, for the states of Create PR to be looked at.
    if (pr) for (const scripts of Object.values(data.pullRequests)) scripts.worktree = pr;

    return new FixtureTransport({
        timeline,
        data,
        gitWrites: { commit, message, discard, init, publish, github, remote, ...(clean && { clean }) },
        branches,
        clone,
        gitHub: { install, signin },
        servers,
    });
}
