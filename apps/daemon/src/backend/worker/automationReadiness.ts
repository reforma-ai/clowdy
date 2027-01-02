import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type ActorContext, actingFor, actorChatOwner } from '../../actor';
import { classifyCloneFailure } from '../../git/cloneEngine';
import { isGitHubComRemote, parseRemote } from '../../git/githubRemote';
import { runGitWrite } from '../../git/remote';
import { GitHubApi } from '../../github/api';

import type {
    AgentInfo,
    AutomationAgentReadiness,
    AutomationCheck,
    AutomationDeviceReport,
    AutomationReadinessRequest,
} from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { RunResult } from '../../process/run';
import type { WorkerMembership, WorkerStore } from './store';

export type AutomationReadinessCheck = (
    request: AutomationReadinessRequest,
    membership: WorkerMembership,
    actor: ActorContext
) => Promise<AutomationDeviceReport>;

const GIT_TIMEOUT_MS = 15_000;
/** The whole check ends before the tunnel gives up on it, and what was not reached by then is unknown. */
const TOTAL_MS = 50_000;
const AGENT_TIMEOUT_MS = 20_000;
const PARALLEL_FOLDERS = 4;

const YES: AutomationCheck = { answer: 'yes', reason: 'ready', fixedBy: 'nobody' };
const no = (reason: AutomationCheck['reason'], subject?: string): AutomationCheck => ({
    answer: 'no',
    reason,
    fixedBy: 'owner',
    ...(subject && { subject: nameOf(subject) }),
});
const unknown = (reason: AutomationCheck['reason'], subject?: string): AutomationCheck => ({
    ...no(reason, subject),
    answer: 'unknown',
});
const nameOf = (text: string) => text.replace(/\p{Cc}/gu, ' ').slice(0, 200) || '?';
/** The answer that needs somebody first: a no, then an unknown, then whichever yes says more. */
function worst(checks: AutomationCheck[]): AutomationCheck {
    return (
        checks.find(check => check.answer === 'no') ??
        checks.find(check => check.answer === 'unknown') ??
        checks.find(check => check.reason !== 'ready') ??
        YES
    );
}

const within = <T>(work: Promise<T>, ms: number): Promise<T | undefined> =>
    Promise.race([work, Bun.sleep(ms).then(() => undefined)]).catch(() => undefined);

/**
 * Whether this device can do the work of an automation now: its agents, the repositories of the Space, and git with the accounts pull requests
 * would come from. It uses what a chat of the Automations account would use, and changes nothing: a push is asked for with `--dry-run`, and a
 * repository that is not here is only listed. No path, address, message of a program or name of an AI account is in the answer.
 */
export function automationReadiness(services: Services, worker: WorkerStore): AutomationReadinessCheck {
    return (request, membership, actor) =>
        actingFor(
            actor.owner,
            async () => {
                const signal = AbortSignal.timeout(TOTAL_MS);
                const [agents, repositories] = await Promise.all([
                    checkAgents(services, request.agents),
                    request.space
                        ? checkRepositories(services, worker, membership.backendId, request.space, signal)
                        : checkAccounts(services),
                ]);
                return { ...agents, ...repositories };
            },
            actorChatOwner(actor)
        );
}

async function checkAgents(
    services: Services,
    wanted: string[] | undefined
): Promise<Pick<AutomationDeviceReport, 'agents' | 'agentList'>> {
    const infos = (await within(services.agents.list(), AGENT_TIMEOUT_MS)) ?? [];
    const ids = wanted ?? infos.filter(info => info.status === 'ready').map(info => info.id);
    const agentList = await Promise.all(
        [...new Set(ids)].map(id =>
            checkAgent(
                services,
                id,
                infos.find(info => info.id === id)
            )
        )
    );
    const problem = ({ answer, reason, name }: AutomationAgentReadiness): AutomationCheck =>
        answer === 'yes' ? YES : { answer, reason, fixedBy: 'owner', subject: name };
    if (agentList.length === 0) return { agents: no('no_agents'), agentList };
    // Agents the work names must all do. Of those the device merely has, one is enough.
    const checks = agentList.map(problem);
    const some = !wanted && checks.some(check => check.answer === 'yes');
    return { agents: some ? YES : worst(checks), agentList };
}

async function checkAgent(
    services: Services,
    id: string,
    info: AgentInfo | undefined
): Promise<AutomationAgentReadiness> {
    const known = { id: nameOf(id), name: nameOf(info?.name ?? id) };
    if (info?.status !== 'ready') return { ...known, answer: 'no', reason: 'agent_missing' };
    await within(services.providers.signedIn(id), AGENT_TIMEOUT_MS);
    const signIn = services.providers.decorate([info])[0]?.signIn;
    if (signIn?.status === 'signed-in')
        return {
            ...known,
            answer: 'yes',
            reason: 'ready',
            ...(signIn.account?.method && { account: signIn.account.method }),
        };
    if (signIn?.status === 'signed-out') return { ...known, answer: 'no', reason: 'agent_signed_out' };
    return { ...known, answer: 'unknown', reason: 'agent_unknown' };
}

type Account = AutomationDeviceReport['pullRequestAccounts'][number];
type GitReport = Pick<AutomationDeviceReport, 'git' | 'project' | 'pullRequestAccounts'>;

/** Without a Space there is no repository to ask about: only whether there is git and an account for pull requests. */
async function checkAccounts(services: Services): Promise<GitReport> {
    if (!Bun.which('git')) return { git: no('git_missing'), pullRequestAccounts: [] };
    const found = await Promise.all([
        appAccount(services),
        nativeAccount(services),
        ...services.gitLabHosts.all().map(host => gitLabAccount(services, host)),
    ]);
    const pullRequestAccounts = uniqueAccounts(found);
    const isUnknown = found.some(entry => entry === 'unknown');
    return {
        git:
            pullRequestAccounts.length > 0
                ? YES
                : isUnknown
                  ? unknown('pull_requests_unknown')
                  : no('pull_requests_signed_out'),
        pullRequestAccounts,
    };
}

/** An account, that there is none, or that nobody could say. */
type AccountAnswer = Account | 'none' | 'unknown';

const uniqueAccounts = (answers: AccountAnswer[]): Account[] => [
    ...new Map(
        answers.filter(entry => typeof entry === 'object').map(entry => [`${entry.host}\0${entry.login}`, entry])
    ).values(),
];

/** The GitHub account behind the connected Clowdy GitHub App. */
async function appAccount({ githubApp }: Services): Promise<AccountAnswer> {
    if (!(await within(githubApp.connected(), GIT_TIMEOUT_MS))) return 'none';
    const api = new GitHubApi({ tokens: githubApp, timeoutMs: GIT_TIMEOUT_MS });
    const login = await within(
        api.account(async call => ((await call('GET', '/user')) as { login?: unknown } | undefined)?.login),
        GIT_TIMEOUT_MS
    );
    return typeof login === 'string' && login ? { host: 'github.com', login: nameOf(login) } : 'unknown';
}

/** The account of the device's own `gh`. */
async function nativeAccount({ gitPublish }: Services): Promise<AccountAnswer> {
    const account = await within(gitPublish.account(), GIT_TIMEOUT_MS);
    if (!account) return 'unknown';
    return account.state === 'ready' ? { host: 'github.com', login: nameOf(account.login) } : 'none';
}

async function gitLabAccount({ glab }: Services, host: string): Promise<AccountAnswer> {
    const login = await within(
        glab.login(host).then(found => found ?? { signedIn: false as const }),
        GIT_TIMEOUT_MS
    );
    if (!login) return 'unknown';
    return login.signedIn ? { host: nameOf(host), login: nameOf(login.login) } : 'none';
}

type Folder = NonNullable<AutomationReadinessRequest['space']>['folders'][number];
type Repository = Folder & { git: NonNullable<Folder['git']> };

async function checkRepositories(
    services: Services,
    worker: WorkerStore,
    backendId: string,
    space: NonNullable<AutomationReadinessRequest['space']>,
    signal: AbortSignal
): Promise<GitReport> {
    const repositories = space.folders.filter((folder): folder is Repository => folder.git !== null);
    if (repositories.length === 0)
        return { project: YES, git: { ...YES, reason: 'no_repository' }, pullRequestAccounts: [] };
    if (!Bun.which('git')) return { project: no('git_missing'), git: no('git_missing'), pullRequestAccounts: [] };

    const roots = new Map(worker.folderLinks(backendId, space.id).map(link => [link.folderId, link.rootPath]));
    const results: { project: AutomationCheck; git: AutomationCheck; account: AccountAnswer }[] = [];
    for (let at = 0; at < repositories.length; at += PARALLEL_FOLDERS)
        results.push(
            ...(await Promise.all(
                repositories
                    .slice(at, at + PARALLEL_FOLDERS)
                    .map(folder => checkRepository(services, folder, roots.get(folder.id), signal))
            ))
        );
    return {
        project: worst(results.map(result => result.project)),
        git: worst(results.map(result => result.git)),
        pullRequestAccounts: uniqueAccounts(results.map(result => result.account)),
    };
}

async function checkRepository(
    services: Services,
    { name, git: { url } }: Repository,
    root: string | undefined,
    signal: AbortSignal
) {
    const remote = parseRemote(url);
    const isGitHub = remote !== undefined && isGitHubComRemote(url);
    const clone = root !== undefined && existsSync(join(root, '.git')) ? root : undefined;
    // A repository set to the App uses nothing else, and a new clone tries the App when git itself was refused.
    const granted =
        isGitHub &&
        (await within(services.githubApp.checkRepository(remote.owner, remote.name), GIT_TIMEOUT_MS))?.state ===
            'granted';
    const isApp = isGitHub && services.githubModes.read(remote.owner, remote.name) === 'app';

    const project = clone
        ? YES
        : granted
          ? willClone(name)
          : isApp
            ? no('clone_denied', name)
            : await canRead(services, url, name, signal);
    const push = isApp
        ? granted
            ? YES
            : no('push_denied', name)
        : await canPush(services, clone ? { root: clone } : { url }, name, signal);
    const throughApp = isApp || (push.answer !== 'yes' && !clone && granted);
    const account = throughApp
        ? await appAccount(services)
        : isGitHub
          ? await nativeAccount(services)
          : remote && services.gitLabHosts.has(remote.host)
            ? await gitLabAccount(services, remote.host)
            : 'unknown';
    const pullRequests =
        typeof account === 'object'
            ? YES
            : account === 'none'
              ? no('pull_requests_signed_out', name)
              : unknown('pull_requests_unknown', name);
    return { project, git: worst([throughApp && granted ? YES : push, pullRequests]), account };
}

const willClone = (name: string): AutomationCheck => ({
    answer: 'yes',
    reason: 'will_clone',
    fixedBy: 'nobody',
    subject: nameOf(name),
});

const NO_NETWORK =
    /Could not resolve host|Connection (?:timed out|refused|reset)|Operation timed out|Network is unreachable|No route to host/i;

/** What a refused git says about access: the other side said no, or nobody can tell. */
function refusal(run: RunResult): 'denied' | 'missing' | 'unknown' {
    if (run.timedOut || run.error === 'stopped' || NO_NETWORK.test(run.stderr)) return 'unknown';
    const kind = classifyCloneFailure(run, run.stderr, run.stdout);
    return kind === 'git_auth_failed' ? 'denied' : kind === 'git_not_installed' ? 'missing' : 'unknown';
}

/** The environment of the device's git, in which SSH asks nothing and learns no new host. */
async function gitEnv({ gitClone }: Services, cwd: string, address?: string): Promise<Record<string, string>> {
    const env = await gitClone.environment.of(cwd, address);
    return {
        ...env,
        GCM_INTERACTIVE: 'never',
        LANGUAGE: 'C',
        ...(!env.GIT_SSH_COMMAND && { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes' }),
    };
}

const SAFE = ['-c', 'protocol.ext.allow=never', '-c', 'core.hooksPath=/dev/null'];

async function canRead(services: Services, url: string, name: string, signal: AbortSignal): Promise<AutomationCheck> {
    const env = await gitEnv(services, tmpdir(), url);
    const run = await runGitWrite(
        tmpdir(),
        [...SAFE, 'ls-remote', '--quiet', '--', url, 'HEAD'],
        env,
        signal,
        GIT_TIMEOUT_MS
    );
    if (run.code === 0 && run.error === undefined) return willClone(name);
    const why = refusal(run);
    return why === 'denied'
        ? no('clone_denied', name)
        : why === 'missing'
          ? no('git_missing')
          : unknown('clone_unknown', name);
}

/** Asks the other side for a push of a new branch and sends none: the server checks the sign-in before it lists what it has. */
async function canPush(
    services: Services,
    at: { root: string } | { url: string },
    name: string,
    signal: AbortSignal
): Promise<AutomationCheck> {
    // Without the repository here, an empty one of our own stands in for it.
    const scratch = 'url' in at ? await mkdtemp(join(tmpdir(), 'clowdy-push-check-')) : undefined;
    const cwd = scratch ?? (at as { root: string }).root;
    try {
        const env = await gitEnv(services, cwd, 'url' in at ? at.url : undefined);
        const git = (...args: string[]) => runGitWrite(cwd, [...SAFE, ...args], env, signal, GIT_TIMEOUT_MS);
        if (scratch) {
            await git('init', '-q', '--template=');
            await git(
                '-c',
                'user.name=Clowdy',
                '-c',
                'user.email=noreply@clowdy.app',
                '-c',
                'commit.gpgsign=false',
                'commit',
                '-q',
                '--allow-empty',
                '-m',
                'Check'
            );
        }
        const run = await git(
            'push',
            '--dry-run',
            '--no-verify',
            '--recurse-submodules=no',
            '--quiet',
            '--',
            'url' in at ? at.url : 'origin',
            `HEAD:refs/heads/clowdy-check-${crypto.randomUUID()}`
        );
        if (run.code === 0 && run.error === undefined) return YES;
        const why = refusal(run);
        return why === 'denied'
            ? no('push_denied', name)
            : why === 'missing'
              ? no('git_missing')
              : unknown('push_unknown', name);
    } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
    }
}
