import { formatRelativeTime, getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import { baseDisplayName } from './baseName';
import { siteOf } from './gitSites';

import type {
    GitBase,
    GitHubRepo,
    GitPullRequestInfo,
    GitRemoteResult,
    GitStatus,
    GitSyncProgress,
    GitSyncResult,
    GitUpstream,
} from '@clowdy/protocol';

/** A status of a place that is a repository. */
type RepositoryStatus = Extract<GitStatus, { isRepository: true }>;

/** The only remote the app moves commits to and from. */
const ORIGIN = 'origin';

export type RemoteActionId = 'fetch' | 'pull' | 'push' | 'sync' | 'update' | 'abort';

/** One direct remote action in the Sync menu. */
export interface RemoteActionView {
    id: 'fetch' | 'pull' | 'push';
    label: string;
    /** How many commits the upstream had when it was last fetched. */
    count?: number;
    disabled: boolean;
}

/** The branch a status is on, nothing for a HEAD that is on none. */
export const branchOf = (status: RepositoryStatus): string | undefined =>
    status.head.kind === 'detached' ? undefined : status.head.name;

/** Whether a branch tracks something on `origin`: its upstream is named `origin/<something>`. */
const onOrigin = (upstream: GitUpstream): boolean => upstream.name.startsWith(`${ORIGIN}/`);

/**
 * How a branch stands with what it tracks, which every action of the sidebar is judged by. The app moves a branch only to and from the branch **of its own name** on origin: that is the
 * only upstream it sends commits to, the same rule as git's own `push.default=simple`. A branch made from another one (`git switch -c feat origin/main` tracks `origin/main`) would be sent to
 * `main` itself, so it counts as not published until it is published under its own name, which also points its upstream there.
 * - `none`: no upstream;
 * - `foreign`: the upstream is on another remote, or is a local branch: the app moves nothing of it;
 * - `renamed`: the upstream is on origin under another name than the branch's;
 * - `gone`: the upstream is `origin/<branch>` and is gone from origin;
 * - `published`: the upstream is `origin/<branch>` and is there, with the counts of the last fetch.
 */
type Tracking = { kind: 'none' } | { kind: 'foreign' | 'renamed' | 'gone' | 'published'; upstream: GitUpstream };

export function trackingOf(status: RepositoryStatus): Tracking {
    const { upstream } = status;

    if (!upstream) return { kind: 'none' };

    if (!onOrigin(upstream)) return { kind: 'foreign', upstream };

    if (upstream.name !== `${ORIGIN}/${branchOf(status)}`) return { kind: 'renamed', upstream };

    return { kind: upstream.gone ? 'gone' : 'published', upstream };
}

const foreignWords = (upstream: GitUpstream): string => `Tracks ${upstream.name}, not ${ORIGIN}`;

/** Fetch and Pull are still available independently of Sync. */
export function remoteActions(status: GitStatus | undefined, switching: boolean): RemoteActionView[] {
    if (status?.isRepository !== true) return [];

    const blocked = !status.origin || switching;
    const tracking = trackingOf(status);
    const behind = tracking.kind === 'published' ? tracking.upstream.behind : 0;
    const ahead = tracking.kind === 'published' ? tracking.upstream.ahead : 0;
    const canPush =
        !blocked &&
        status.head.kind === 'branch' &&
        !status.merging &&
        !status.rebasing &&
        tracking.kind !== 'foreign' &&
        (tracking.kind !== 'published' || (ahead > 0 && behind === 0));

    return [
        {
            id: 'fetch',
            get label() {
                return m.desktop_workspace_fetch_origin_text();
            },
            disabled: blocked,
        },
        {
            id: 'pull',
            get label() {
                return m.desktop_workspace_pull_origin_text();
            },
            ...(behind > 0 && { count: behind }),
            disabled:
                blocked ||
                status.head.kind !== 'branch' ||
                tracking.kind !== 'published' ||
                !!status.merging ||
                !!status.rebasing,
        },
        {
            id: 'push',
            get label() {
                return m.desktop_workspace_push_origin_text();
            },
            ...(ahead > 0 && { count: ahead }),
            disabled: !canPush,
        },
    ];
}

/** `1 commit`, `2 commits`. */
export const commitsWords = (count: number): string => m.desktop_settings_git_commit_count({ count });

/**
 * When the last fetch was, in GitHub Desktop's words: `Last fetched 3 minutes ago`, `Last fetched just now` under a minute, and `Never fetched` for a repository that has not fetched
 * (`GitStatus.lastFetchedAt` is absent). The unit is the largest that fits, rounded down: minutes, hours, days, weeks, months, years.
 */
export function lastFetchedWords(at: number | undefined, now: number): string {
    if (at === undefined) return m.desktop_workspace_never_fetched_text();

    const minutes = Math.floor(Math.max(0, now - at) / 60_000);
    const style = getLocale() === 'en' ? 'long' : 'short';
    const ago = (count: number, unit: Intl.RelativeTimeFormatUnit) =>
        m.desktop_settings_git_fetched_time({ when: formatRelativeTime(-count, unit, { style }) });

    if (minutes < 1) return m.desktop_workspace_last_fetched_just_now_text();

    if (minutes < 60) return ago(minutes, 'minute');

    const hours = Math.floor(minutes / 60);

    if (hours < 24) return ago(hours, 'hour');

    const days = Math.floor(hours / 24);

    if (days < 7) return ago(days, 'day');

    if (days < 30) return ago(Math.floor(days / 7), 'week');

    return days < 365 ? ago(Math.floor(days / 30), 'month') : ago(Math.floor(days / 365), 'year');
}

export type SyncKind =
    | 'running'
    | 'init'
    | 'clone'
    | 'publish_repository'
    | 'no_origin'
    | 'blocked'
    | 'publish'
    | 'sync'
    | 'pull'
    | 'push'
    | 'generate'
    | 'merge'
    | 'update'
    | 'fetch';

/** The sync button's copy, progress and counts. */
export interface SyncView {
    kind: SyncKind;
    label: string;
    line?: string;
    ahead?: number;
    behind?: number;
    action?: 'sync' | 'update' | 'fetch' | 'init' | 'clone' | 'publish_repository';
    reason?: string;
    tone?: 'warning' | 'danger';
    /** Extra detail for a tooltip, when the button's words alone do not explain the action or its counts. */
    title?: string;
}

/** The words of the state where the sync button makes a folder a repository, and of the toast that says it failed, in one place so the view and its tests say the same words. */
export const CREATE_REPOSITORY_TEXT = {
    get action() {
        return m.desktop_git_create_action();
    },
    get running() {
        return m.desktop_git_create_running();
    },
    get line() {
        return m.desktop_git_create_line();
    },
    get title() {
        return m.desktop_git_init_folder();
    },
    get failed() {
        return m.desktop_git_create_failed();
    },
} as const;

/** The words of the state where the sync button publishes a repository that has no origin to GitHub (GitHub Desktop's own), in one place so the view and its tests say the same words. */
export const PUBLISH_REPOSITORY_TEXT = {
    get action() {
        return m.desktop_git_publish_sync_action();
    },
    get line() {
        return m.desktop_git_publish_sync_line();
    },
    get title() {
        return m.desktop_git_create_repo_to_publish();
    },
} as const;

/**
 * The sync button of a place whose folder is no repository: it offers to make it one (`Create repository`), and says so while that runs. Nothing for a repository, which has its own states
 * (`syncButton`), for a status not read yet, and for a worktree, which always is a repository whatever a read says of it: only a folder's own checkout can be offered one.
 */
export function createRepositoryButton(
    status: GitStatus | undefined,
    workspaceId: string | undefined,
    creating: boolean
): SyncView | undefined {
    if (status?.isRepository !== false || workspaceId !== undefined) return undefined;

    if (creating)
        return { kind: 'running', label: CREATE_REPOSITORY_TEXT.running, reason: 'A repository is being created' };

    return {
        kind: 'init',
        label: CREATE_REPOSITORY_TEXT.action,
        line: CREATE_REPOSITORY_TEXT.line,
        action: 'init',
        title: CREATE_REPOSITORY_TEXT.title,
    };
}

/** The button of a Space folder whose repository is known and not cloned here yet. */
export function cloneRepositoryButton(
    clone: { hasFiles?: true } | undefined,
    isCloning: boolean
): SyncView | undefined {
    if (isCloning) return { kind: 'running', label: m.desktop_settings_clone_pending() };
    if (!clone) return undefined;
    return {
        kind: 'clone',
        label: m.desktop_settings_copy_clone_repository(),
        line: m.desktop_space_folders_not_cloned(),
        action: 'clone',
    };
}

/** Show progress, prefer publishing or pulling incoming upstream commits, then update from the base before pushing. Fetch is the fallback. */
export function syncButton(
    status: GitStatus | undefined,
    running: RemoteActionId | undefined,
    now: number,
    phase?: GitSyncProgress['phase']
): SyncView | undefined {
    if (status?.isRepository !== true) return undefined;

    if (running !== undefined) {
        const label = phase ? SYNC_WORDS[phase] : RUNNING_WORDS[running];
        return { kind: 'running', label, reason: 'An action is running' };
    }

    if (!status.origin) {
        // A branch with a commit, with no merge or rebase half done, is what Publish repository can send; anything else has nothing to publish yet.
        if (status.head.kind === 'branch' && !status.merging && !status.rebasing)
            return {
                kind: 'publish_repository',
                label: PUBLISH_REPOSITORY_TEXT.action,
                line: PUBLISH_REPOSITORY_TEXT.line,
                action: 'publish_repository',
                title: PUBLISH_REPOSITORY_TEXT.title,
            };

        const hasConflicts = (status.merging?.conflicts ?? 0) > 0;
        return {
            kind: 'no_origin',
            get label() {
                return m.desktop_workspace_no_origin_text();
            },
            line: hasConflicts ? m.desktop_workspace_resolve_conflicts_first_text() : 'Nothing to sync with',
            ...(hasConflicts && { tone: 'danger' as const }),
            reason: hasConflicts
                ? m.desktop_workspace_resolve_conflicts_first_text()
                : m.desktop_workspace_no_origin_text(),
            title: hasConflicts
                ? m.desktop_workspace_resolve_conflicts_first_text()
                : m.desktop_git_add_origin_for_sync(),
        };
    }

    const { head, merging, rebasing } = status;
    const blocked =
        head.kind === 'detached'
            ? {
                  line: m.desktop_workspace_head_is_detached_text(),
                  get title() {
                      return m.desktop_workspace_check_out_a_branch_before_syncing_text();
                  },
              }
            : head.kind === 'unborn'
              ? {
                    line: m.desktop_workspace_no_commits_yet_text(),
                    get title() {
                        return m.desktop_workspace_make_your_first_commit_before_syncing_text();
                    },
                }
              : rebasing
                ? {
                      line: m.desktop_workspace_rebase_in_progress_text(),
                      get title() {
                          return m.desktop_workspace_continue_or_abort_the_rebase_first_text();
                      },
                  }
                : merging && {
                      line:
                          merging.conflicts > 0
                              ? m.desktop_workspace_resolve_conflicts_first_text()
                              : m.desktop_workspace_merge_in_progress_text(),
                      ...(merging.conflicts > 0 && { tone: 'danger' as const }),
                      get title() {
                          return merging.conflicts > 0
                              ? m.desktop_workspace_resolve_conflicts_first_text()
                              : m.desktop_workspace_complete_or_abort_the_merge_first_text();
                      },
                  };

    if (blocked)
        return {
            kind: 'blocked',
            get label() {
                return m.desktop_workspace_sync();
            },
            ...blocked,
            reason: blocked.line,
        };

    const tracking = trackingOf(status);
    const fetched = lastFetchedWords(status.lastFetchedAt, now);
    const update = updateFromBase(status);
    const updateView: SyncView | undefined = update && {
        ...update,
        kind: 'update',
        line: fetched,
        action: 'update',
    };

    if (tracking.kind === 'foreign') {
        const line = foreignWords(tracking.upstream);
        return (
            updateView ?? {
                kind: 'fetch',
                get label() {
                    return m.desktop_workspace_fetch_origin_text();
                },
                line,
                action: 'fetch',
            }
        );
    }

    const publish = `Publish as ${ORIGIN}/${branchOf(status)}`;
    const label = 'Publish branch';

    if (tracking.kind === 'none')
        return { kind: 'publish', label, line: 'Publish this branch to origin', action: 'sync', title: publish };

    if (tracking.kind === 'gone')
        return {
            kind: 'publish',
            label,
            line: `Upstream gone from ${ORIGIN}`,
            action: 'sync',
            tone: 'warning',
            title: publish,
        };

    if (tracking.kind === 'renamed')
        return {
            kind: 'publish',
            label,
            line: `Tracks ${tracking.upstream.name}`,
            action: 'sync',
            title: publish,
        };

    const { ahead, behind } = tracking.upstream;
    if (behind === 0 && updateView) return updateView;

    if (ahead > 0 || behind > 0) {
        const kind = ahead > 0 ? (behind > 0 ? 'sync' : 'push') : 'pull';
        const label =
            kind === 'sync'
                ? m.desktop_workspace_pull_and_push_commits({ commits: commitsWords(ahead) })
                : kind === 'push'
                  ? m.desktop_workspace_push_commits({ commits: commitsWords(ahead) })
                  : m.desktop_workspace_pull_commits({ commits: commitsWords(behind) });
        const details = [behind > 0 && `${commitsWords(behind)} to pull`, ahead > 0 && `${commitsWords(ahead)} to push`]
            .filter(Boolean)
            .join(' and ');
        return {
            kind,
            label,
            line: kind === 'sync' ? m.desktop_workspace_sync_commits({ pull: behind, push: ahead }) : fetched,
            action: 'sync',
            ...(ahead > 0 && { ahead }),
            ...(behind > 0 && { behind }),
            title: details,
        };
    }

    return {
        kind: 'fetch',
        get label() {
            return m.desktop_workspace_fetch_origin_text();
        },
        line: fetched,
        action: 'fetch',
    };
}

/** Incoming changes take precedence. An unknown nondefault target keeps the normal Sync action. */
export function syncIntegration(
    status: GitStatus | undefined,
    info: Extract<GitPullRequestInfo, { isRepository: true }> | undefined,
    view: SyncView | undefined,
    canGenerate: boolean
): { action: 'generate' | 'merge'; branch: string } | undefined {
    if (view?.kind !== 'fetch' && view?.kind !== 'push' && view?.kind !== 'publish') return undefined;
    if (status?.isRepository !== true || status.head.kind !== 'branch') return undefined;

    const { base } = status;
    const branch = githubBaseName(base);
    if (!branch || branch === status.head.name || base.state !== 'ready' || base.ahead === 0 || base.behind > 0)
        return undefined;

    const comparison = info?.comparisonBranch;
    if (comparison?.name !== branch) return undefined;

    if (comparison.protection === 'unprotected' || comparison.protection === 'local') {
        return comparison.local ? { action: 'merge', branch } : undefined;
    }
    if (canGenerate && (comparison.protection === 'protected' || info?.defaultBranch === branch)) {
        return { action: 'generate', branch };
    }
}

/** A conflict can be reported before the refreshed status reaches the commit section. Successful actions need no separate line. */
export function remoteNotice(result: GitRemoteResult | GitSyncResult): { words: string; tone: 'warning' } | undefined {
    if (result.state === 'done' && 'baseWarning' in result && result.baseWarning) {
        const { branch, reason } = result.baseWarning;
        const words =
            reason === 'checked_out'
                ? `Couldn't update local ${branch}: it's open in another worktree`
                : `Couldn't update local ${branch}`;
        return { words, tone: 'warning' };
    }
    if (result.state !== 'conflicts' || result.conflicts === 0) return undefined;

    const { conflicts } = result;

    return {
        words: conflicts === 1 ? '1 conflict' : `${conflicts} conflicts`,
        tone: 'warning',
    };
}

/** Sync can follow a first commit or a completed merge. Origin and a named branch are required. */
export function syncBlock(status: GitStatus | undefined): string | undefined {
    if (status?.isRepository !== true) return m.desktop_conversation_not_a_repository();
    if (!status.origin) return m.desktop_workspace_no_origin_text();
    if (status.head.kind === 'detached') return m.desktop_workspace_head_is_detached_text();
    if (status.rebasing) return m.desktop_workspace_continue_or_abort_the_rebase_first_text();
    if ((status.merging?.conflicts ?? 0) > 0) return m.desktop_workspace_a_merge_is_in_progress_text();

    const tracking = trackingOf(status);
    return tracking.kind === 'foreign' ? foreignWords(tracking.upstream) : undefined;
}

export const SYNC_WORDS: Record<GitSyncProgress['phase'], string> = {
    fetch: 'Fetching origin',
    merge: 'Merging from origin',
    get push() {
        return m.desktop_workspace_pushing_origin();
    },
};

export const RUNNING_WORDS: Record<RemoteActionId, string> = {
    fetch: 'Fetching origin',
    pull: 'Pulling origin',
    get push() {
        return m.desktop_workspace_pushing_origin();
    },
    get sync() {
        return m.desktop_workspace_syncing();
    },
    update: 'Updating',
    abort: 'Aborting merge',
};

/**
 * The name GitHub knows a base by, from the base the Changes tab compares with (`GitBase.name`): `origin/main` is `main`, and a local `main` stays `main`. A base that is a commit (a
 * short hash) has no such name here, and the compare page is then left to choose its own.
 */
export function githubBaseName(base: GitBase | undefined): string | undefined {
    if (base?.state !== 'ready' && base?.state !== 'no_merge_base') return undefined;

    const name = baseDisplayName(base.name);

    return /^[0-9a-f]{7,40}$/i.test(name) ? undefined : name;
}

/**
 * Update from the base, when the branch is behind the branch it is compared with and is not that branch. Nothing while a merge is in progress (the banner owns that), on a detached HEAD,
 * and when the base is not behind.
 */
export function updateFromBase(
    status: GitStatus | undefined
): { label: string; behind: number; title: string } | undefined {
    if (status?.isRepository !== true || status.merging || status.rebasing || status.head.kind !== 'branch')
        return undefined;

    const { base, head } = status;
    const name = githubBaseName(base);

    if (
        base.state !== 'ready' ||
        base.behind === 0 ||
        name === undefined ||
        name === head.name ||
        base.name === head.name
    )
        return undefined;

    return {
        label: m.desktop_git_update_from({ name }),
        behind: base.behind,
        title: `${commitsWords(base.behind)} to merge from ${name}`,
    };
}

/**
 * Whether this branch can be proposed against the base shown in Changes.
 * A push, when one is still needed, is part of that action.
 */
export function canCreatePullRequest(status: GitStatus | undefined): boolean {
    if (!pullRequestPushState(status)) return false;
    if (status?.isRepository !== true || status.head.kind !== 'branch') return false;

    const { base, head } = status;

    if (githubBaseName(base) === head.name || (base.state === 'ready' && base.ahead === 0)) return false;

    return true;
}

/** Whether creation is safe, and whether the committed branch needs pushing first. */
export function pullRequestPushState(status: GitStatus | undefined): 'push' | 'ready' | undefined {
    if (
        status?.isRepository !== true ||
        !status.origin ||
        status.head.kind !== 'branch' ||
        status.merging ||
        status.rebasing
    )
        return undefined;
    const tracking = trackingOf(status);
    if (tracking.kind === 'foreign') return undefined;
    if (tracking.kind !== 'published') return 'push';
    if (tracking.upstream.ahead > 0 && tracking.upstream.behind > 0) return undefined;
    return tracking.upstream.ahead > 0 ? 'push' : 'ready';
}

/** A host a web address can be built on: a hostname, with a port when the remote names one. */
const WEB_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/i;

/**
 * Open GitLab's form with the comparison base as its target when known: on GitLab.com, or on the repository's own host when the daemon reads it as a GitLab host (`provider`), which a
 * self-managed instance is once the user added it.
 */
export function gitLabMergeRequestLink(
    status: GitStatus | undefined,
    repo: GitHubRepo | undefined,
    provider?: 'gitlab'
): string | undefined {
    if (
        !repo ||
        (repo.host !== 'gitlab.com' && provider !== 'gitlab') ||
        !WEB_HOST.test(repo.host) ||
        status?.isRepository !== true ||
        !status.origin ||
        status.head.kind !== 'branch'
    )
        return undefined;

    if (!canCreatePullRequest(status)) return undefined;

    const project = [...repo.owner.split('/'), repo.name].map(encodeURIComponent).join('/');
    const query = new URLSearchParams({ 'merge_request[source_branch]': status.head.name });
    const base = githubBaseName(status.base);
    if ('name' in status.base && status.base.name && !base) return undefined;
    if (base) query.set('merge_request[target_branch]', base);
    return `https://${repo.host.toLowerCase()}/${project}/-/merge_requests/new?${query}`;
}

/** Open GitHub's form with the comparison base when known. */
export function gitHubPullRequestLink(status: GitStatus | undefined, repo: GitHubRepo | undefined): string | undefined {
    if (repo?.host !== 'github.com' || status?.isRepository !== true || !status.origin || status.head.kind !== 'branch')
        return undefined;

    if (!canCreatePullRequest(status)) return undefined;

    const base = githubBaseName(status.base);
    if ('name' in status.base && status.base.name && !base) return undefined;
    return `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/compare/${base ? `${encodeURIComponent(base)}...` : ''}${encodeURIComponent(status.head.name)}?quick_pull=1`;
}

/** Open the form of a site Clowdy reads no pull requests of (`gitSites`), with the comparison base when known. */
export function sitePullRequestLink(status: GitStatus | undefined, repo: GitHubRepo | undefined): string | undefined {
    const site = siteOf(repo);
    if (!site || !repo || status?.isRepository !== true || status.head.kind !== 'branch') return undefined;

    if (!canCreatePullRequest(status)) return undefined;

    const base = githubBaseName(status.base);
    if ('name' in status.base && status.base.name && !base) return undefined;
    return site.pullRequestUrl(repo, status.head.name, base);
}

/** What a commit goes to: the branch checked out (`detached HEAD` for none), and whether it is the branch the work is compared with, which is where a commit goes straight to the base. */
export interface CommitTarget {
    name: string;
    onBase: boolean;
}

/**
 * Where a commit made now would land. `onBase` is the rule of Create PR's `Switch to a feature branch`: the branch is the base the Changes tab compares with (`githubBaseName`, so `main`
 * is the base whether the compared ref is `origin/main` or `main`). Nothing for a place that is not a repository.
 */
export function commitTarget(status: GitStatus | undefined): CommitTarget | undefined {
    if (status?.isRepository !== true) return undefined;

    const branch = branchOf(status);

    return branch === undefined
        ? { name: 'detached HEAD', onBase: false }
        : { name: branch, onBase: githubBaseName(status.base) === branch };
}

export function commitLabel(files: number): string {
    return m.desktop_git_commit_files({ count: files });
}

/** Why a commit is not taken, as GitHub Desktop's tooltips say it: no summary first, then no file ticked. Nothing when it can be made. */
export function commitBlock(message: string, ticked: number): string | undefined {
    if (message.trim() === '') return m.desktop_workspace_a_commit_summary_is_required_to_commit_text();

    return ticked === 0 ? m.desktop_workspace_select_one_or_more_files_to_commit_text() : undefined;
}

/**
 * Heuristic shared with Autopilot: a branch with an `origin` remote is treated as protected when it matches
 * the folder's configured base branch (or `main` by default).
 */
export function isProtectedBranch({
    branch,
    protectedBranch,
    hasOrigin,
}: {
    branch: string | undefined;
    protectedBranch: string | undefined;
    hasOrigin: boolean;
}): boolean {
    if (!hasOrigin || !branch) return false;
    return branch.replace(/^origin\//, '') === (protectedBranch || 'main').replace(/^origin\//, '');
}

/** Whether git's line is a push that origin refused because it has commits the branch lacks (`! [rejected] main -> main (fetch first)`): a fetch is what comes next, as GitHub Desktop's `Newer Commits on Remote` offers. */
export const isFetchFirst = (line: string): boolean => /\[rejected\].*\(fetch first\)/.test(line);
