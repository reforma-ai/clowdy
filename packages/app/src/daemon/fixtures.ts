import { resolveChannelConfig } from './channelConfig';
import { withFixtureAutomationSaves } from './fixtureAutomationSaves';
import {
    createFixtureData,
    FIXTURE_SETUP_SCRIPTS,
    withFixtureBrowser,
    withFixtureImages,
    withFixtureLastRun,
    withFixtureSetup,
    withFixtureWorkspace,
    withFixtureWorktrees,
} from './fixtureData';
import { FIXTURE_BRANCH_SCRIPTS } from './fixtureGitBranches';
import { FIXTURE_CLONE_SCRIPTS } from './fixtureGitClone';
import { FIXTURE_GITHUB_INSTALL_SCRIPTS, FIXTURE_GITHUB_SIGNIN_SCRIPTS } from './fixtureGitHubSetup';
import { FIXTURE_GIT_IDENTITY_SCRIPTS } from './fixtureGitIdentity';
import { FIXTURE_FORGE_SCRIPTS, FIXTURE_GITLAB_SCRIPTS, FIXTURE_GITLAB_SELF_HOST } from './fixtureGitLabSetup';
import { FIXTURE_GITHUB_SCRIPTS, FIXTURE_PUBLISH_SCRIPTS } from './fixtureGitPublish';
import { FIXTURE_REMOTE_SCRIPTS } from './fixtureGitRemote';
import { fixtureServersOptions } from './fixtureServers';
import { FIXTURE_SSH_KEY_SCRIPTS } from './fixtureSshKey';
import { FIXTURE_SUDO_SCRIPTS, fixtureSudoRequests } from './fixtureSudo';
import { FixtureTransport } from './fixtureTransport';

import type { FixturePullRequestScript, FixtureSetupScript } from './fixtureData';
import type { FixtureBranchScript } from './fixtureGitBranches';
import type { FixtureCloneScript } from './fixtureGitClone';
import type { FixtureGitHubInstallScript, FixtureGitHubSignInScript } from './fixtureGitHubSetup';
import type { FixtureGitIdentityScript } from './fixtureGitIdentity';
import type { FixtureForgeScript, FixtureGitLabScript } from './fixtureGitLabSetup';
import type { FixtureGitHubScript, FixturePublishScript } from './fixtureGitPublish';
import type { FixtureRemoteScript } from './fixtureGitRemote';
import type {
    FixtureCommitScript,
    FixtureDiscardScript,
    FixtureInitScript,
    FixtureMessageScript,
} from './fixtureGitWrites';
import type { FixtureServersOptions } from './fixtureServers';
import type { FixtureSshKeyScript } from './fixtureSshKey';
import type { FixtureSudoScript } from './fixtureSudo';

/*
 * The fixture daemon as the page's address asks for it. Only the dev server and the tests load this module (`createTransport` imports it on demand in
 * development), so a packaged app carries none of the fixtures.
 */

export interface FixtureOptions {
    timeline: boolean;
    agentIsolation?: 'available' | 'unavailable';
    worktree?: true;
    worktrees?: true;
    browser?: true;
    images?: true;
    automations?: true;
    clean?: true;
    base?: true;
    commit?: FixtureCommitScript;
    message?: FixtureMessageScript;
    discard?: Exclude<FixtureDiscardScript, 'ok'>;
    init?: Exclude<FixtureInitScript, 'ok'>;
    publish?: Exclude<FixturePublishScript, 'ok'>;
    github?: Exclude<FixtureGitHubScript, 'ready'>;
    gitlab?: Exclude<FixtureGitLabScript, 'ready'>;
    forge?: FixtureForgeScript;
    sshKey?: FixtureSshKeyScript;
    author?: FixtureGitIdentityScript;
    install?: FixtureGitHubInstallScript;
    signin?: FixtureGitHubSignInScript;
    remote?: FixtureRemoteScript;
    pr?: FixturePullRequestScript;
    branches?: FixtureBranchScript[];
    clone?: FixtureCloneScript;
    servers?: FixtureServersOptions;
    setup?: FixtureSetupScript;
    sudo?: FixtureSudoScript;
    tools?:
        | 'missing'
        | 'running'
        | 'failed'
        | 'done'
        | 'ignored'
        | 'no_installer'
        | 'unsupported'
        | 'partial'
        | 'profile';
}

/** The words the page's `&pr=` switch knows: what `GET git/pull-request` says of the fixture's worktree. */
const PULL_REQUEST_SCRIPTS = [
    'none',
    'open',
    'draft',
    'merged',
    'closed',
    'no_gh',
    'not_signed_in',
    'no_remote',
    'unavailable',
] as const satisfies readonly FixturePullRequestScript[];

/** The value of a switch of the page's address when it is one of the words the switch knows. */
const oneOf = <T extends string>(value: string | null, words: readonly T[]): T | undefined =>
    words.find(word => word === value);

/**
 * The fixtures the page's address asks for with `?fixtures` (`?fixtures=static` leaves out the timed events, `&worktree` adds the chat that works in a dirty worktree, `?chat=c-9`, whose changes
 * the side panel's Changes tab shows; `&browser` adds `?chat=c-13`, whose finished turn drove the browser (the cards of the sites it opened and the rows of its calls); `&commit=signing|hook|slow` and `&message=failed|slow` say how a commit and a request for its message end there, which the screenshots of the commit
 * box use; `&discard=slow|refused|hook` says how a discard of a file's changes ends (it takes a while, git refuses the file, a post-checkout hook fails after the file is back); `&init=slow|failed` says how Create repository ends in a folder that is none (it takes a while, or the first commit fails); `&publish=slow|failed|taken` says how Publish Repository ends for a repository with no `origin` (`&remote=no_origin`): it takes a while, it makes the repository and then fails to push the branch (so `origin` is set and the sync button offers Publish branch), or the folder's own name is already a repository of the account; `&github=slow|no_gh|not_signed_in|failed|no_git|none|no_installer` says what the machine has, which the dialog's read of the GitHub account and Settings > Source control > GitHub both show: the read takes a while, `gh` is not installed, it has no login for github.com, the read cannot be asked, `git` is not installed, neither is, or `gh` is not installed and the machine has no installer for it (the guide); `&gitlab=slow|no_glab|not_signed_in|failed|no_installer` says the same of the GitLab CLI, which Settings > Source control > GitLab, the Changes tab's GitLab card and the Publish dialog's GitLab destinations show (without it `glab` is signed in on GitLab.com and on the self-managed `gitlab.acme.dev`); `&forge=gitlab|gitlab_self` puts every fixture repository's `origin` on GitLab.com or on `gitlab.acme.dev`, so what `&pr=` scripts is a merge request (`!128`, Generate MR, Create MR on GitLab); `&forge=bitbucket` puts them on Bitbucket, whose pull requests start in the browser, and `&sshkey=ready|locked|no_ssh|old` says what the machine's SSH key is (none without it); `&install=running|failed` and `&signin=running|failed` say how an install of `git`, `gh` or `glab` from those blocks and its sign-in end (they never end, or they fail; they go through without it); `&remote=slow|behind|ahead|level|never|diverged|rejected|signing|offline|renamed|no_origin|detached|unborn` says how a fetch, a pull and a push end and where the branch stands against its upstream
 * and when the repository last fetched (the sync button's states), `&pr=none|open|draft|merged|closed|no_gh|not_signed_in|no_remote|unavailable` what GitHub says of the worktree's branch (`open` by default,
 * `none` is the one that offers Create PR), `&clean` leaves the worktree with nothing uncommitted (hiding the commit form), and `&base` puts the worktree on `main`, the branch the work is compared with; `&branches=remote,held,dirty,refused,slow,warned,merged,idle`, any of the
 * words joined by commas, says what the folder's branches and a switch from the Changes sidebar's branch button, or from the new chat's pill, are like: branches only origin has, branches that worktrees hold, a checkout with
 * changes, a switch that is refused for the chats working there, a switch that takes a while, a switch whose `post-checkout` hook failed after it, a merged worktree, and every chat at rest, which the new chat's pill needs to show a tree with changes alone: it counts the chats of the fixtures that work in the folder;
 * `&clone=slow|failed` says how a clone from Add from Git… ends: it stops at 42% and waits to be cancelled, or git fails with its line and a hint; without it the clone goes through;
 * `&tools=missing|running|failed|done|ignored|no_installer|unsupported|partial|profile` sets the developer tools state and `&install=running|failed` controls installs from that list too;
 * `&setup=running|failed|blocked|done|skipped` adds `?chat=c-9` with its worktree's setup going, failed at a command, failed at the checkout, over, or continued without the command;
 * `&sudoAsk=chat|install|user|expiring|many` opens the sudo dialog, where the password `wrong` is refused;
 * `&servers=running,failed` says what the two preview servers of the Car Rental project (`buzz-api`, `buzz-web`) start as, each of `stopped`, `starting`, `running`, `external`, `failed` and `invalid`, and
 * `none` leaves the project with no server and no launch file, `problem` adds a launch file that cannot be read; without it both are stopped, and Play and Stop move them: see `fixtureServers.ts`). A word a switch does not know is left out.
 */
export function fixtureOptions(search: string): FixtureOptions {
    const params = new URLSearchParams(search);
    const commit = oneOf(params.get('commit'), ['signing', 'hook', 'slow'] as const);
    const message = oneOf(params.get('message'), ['failed', 'slow'] as const);
    const discard = oneOf(params.get('discard'), ['slow', 'refused', 'hook'] as const);
    const init = oneOf(params.get('init'), ['slow', 'failed'] as const);
    const publish = oneOf(params.get('publish'), FIXTURE_PUBLISH_SCRIPTS);
    const github = oneOf(params.get('github'), FIXTURE_GITHUB_SCRIPTS);
    const gitlab = oneOf(params.get('gitlab'), FIXTURE_GITLAB_SCRIPTS);
    const sshKey = oneOf(params.get('sshkey'), FIXTURE_SSH_KEY_SCRIPTS);
    const author = oneOf(params.get('author'), FIXTURE_GIT_IDENTITY_SCRIPTS);
    const forge = oneOf(params.get('forge'), FIXTURE_FORGE_SCRIPTS);
    const install = oneOf(params.get('install'), FIXTURE_GITHUB_INSTALL_SCRIPTS);
    const signin = oneOf(params.get('signin'), FIXTURE_GITHUB_SIGNIN_SCRIPTS);
    const remote = oneOf(params.get('remote'), FIXTURE_REMOTE_SCRIPTS);
    const clone = oneOf(params.get('clone'), FIXTURE_CLONE_SCRIPTS);
    const pr = oneOf(params.get('pr'), PULL_REQUEST_SCRIPTS);
    const setup = oneOf(params.get('setup'), FIXTURE_SETUP_SCRIPTS);
    const sudo = oneOf(params.get('sudoAsk'), FIXTURE_SUDO_SCRIPTS);
    const tools = oneOf(params.get('tools'), [
        'missing',
        'running',
        'failed',
        'done',
        'ignored',
        'no_installer',
        'unsupported',
        'partial',
        'profile',
    ] as const);
    const branches = (params.get('branches') ?? '')
        .split(',')
        .flatMap(word => oneOf(word.trim(), FIXTURE_BRANCH_SCRIPTS) ?? []);

    return {
        timeline: params.get('fixtures') !== 'static',
        ...(params.has('agentIsolation') && {
            agentIsolation: params.get('agentIsolation') === 'unavailable' ? 'unavailable' : 'available',
        }),
        ...(params.has('worktree') && { worktree: true as const }),
        ...(params.has('worktrees') && { worktrees: true as const }),
        ...(params.has('browser') && { browser: true as const }),
        ...(params.has('images') && { images: true as const }),
        ...(params.has('automations') && { automations: true as const }),
        ...(params.has('clean') && { clean: true as const }),
        ...(params.has('base') && { base: true as const }),
        ...(commit && { commit }),
        ...(message && { message }),
        ...(discard && { discard }),
        ...(init && { init }),
        ...(publish && { publish }),
        ...(github && { github }),
        ...(gitlab && { gitlab }),
        ...(forge && { forge }),
        ...(sshKey && { sshKey }),
        ...(author && { author }),
        ...(install && { install }),
        ...(signin && { signin }),
        ...(remote && { remote }),
        ...(pr && { pr }),
        ...(branches.length > 0 && { branches }),
        ...(clone && { clone }),
        ...(setup && { setup }),
        ...(sudo && { sudo }),
        ...(tools && { tools }),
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
        gitlab,
        forge,
        sshKey,
        author,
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
          : options.setup
            ? withFixtureSetup(withFixtureWorkspace(createFixtureData()), options.setup)
            : createFixtureData();
    const withBrowser = options.browser ? withFixtureBrowser(fixtures) : fixtures;
    const withImages = options.images ? withFixtureImages(withBrowser) : withBrowser;
    const data = options.automations ? withFixtureAutomationSaves(withImages) : withImages;

    // The worktree's branch is the branch the work is compared with, which is where a commit goes straight to the base.
    if (base) for (const chat of data.chats) if (chat.workspace) chat.workspace.branch = 'main';

    // Every repository on another site instead of GitHub, for the merge request states to be looked at.
    if (forge) {
        const host = { gitlab: 'gitlab.com', gitlab_self: FIXTURE_GITLAB_SELF_HOST, bitbucket: 'bitbucket.org' }[forge];

        for (const git of Object.values(data.git))
            if (git.remoteUrl) git.remoteUrl = git.remoteUrl.replace('github.com', host);
    }

    // What GitHub says of the worktree's branch, for the states of Create PR to be looked at.
    if (pr) for (const scripts of Object.values(data.pullRequests)) scripts.worktree = pr;

    const transport = new FixtureTransport({
        timeline,
        agentIsolation: options.agentIsolation,
        data,
        gitWrites: { commit, message, discard, init, publish, github, remote, ...(clean && { clean }) },
        branches,
        clone,
        gitHub: { install, signin },
        tools: options.tools,
        ...(gitlab && { gitLab: gitlab }),
        ...(sshKey && { sshKey }),
        ...(author && { author }),
        servers,
        ...(options.sudo && { sudo: fixtureSudoRequests(options.sudo) }),
    });
    transport.capabilities = {
        ...resolveChannelConfig({}).capabilities,
        deviceTools: options.tools !== 'unsupported',
        setupRetry: true,
    };

    return transport;
}
