import type { TextColor } from '@clowdy/components/Text';
import type { GitChangeKind, GitHubAccess, GitHubRepo, GitPullRequestState } from '@clowdy/protocol';
import type { BranchSummary } from './gitFacts';

/** How a pull request's state is worded. */
export const PULL_REQUEST_STATE_LABEL: Record<GitPullRequestState, string> = {
    open: 'Open',
    draft: 'Draft',
    merged: 'Merged',
    closed: 'Closed',
};

/** What a changed file is called and drawn as: the letter of its status in the colour that status has in the lists of a tool such as this, and its name for a tooltip and a screen reader. */
export const CHANGE_KIND_VIEW: Record<GitChangeKind, { glyph: string; label: string; color: TextColor }> = {
    added: { glyph: 'A', label: 'Added', color: 'success' },
    modified: { glyph: 'M', label: 'Modified', color: 'warning' },
    deleted: { glyph: 'D', label: 'Deleted', color: 'danger' },
    renamed: { glyph: 'R', label: 'Renamed', color: 'accent' },
    copied: { glyph: 'C', label: 'Copied', color: 'accent' },
    typechange: { glyph: 'T', label: 'Type changed', color: 'secondary' },
    conflicted: { glyph: 'U', label: 'Conflicted', color: 'danger' },
};

/** A file's path as a folder and a name: `src/booking/` and `price.ts`; the folder is empty for a file at the top. */
export function splitPath(path: string): { folder: string; name: string } {
    const cut = path.lastIndexOf('/') + 1;

    return { folder: path.slice(0, cut), name: path.slice(cut) };
}

/** Whether the branch has files to show against its base: there is a base to count from, and something changed. */
export const hasBranchFiles = (summary: BranchSummary | undefined): summary is BranchSummary =>
    summary !== undefined && summary.baseState === 'ready' && summary.files > 0;

/** The branch's totals as the signs `+104 −38` write them (a real minus sign, as the tool cards have it). */
export const additionsWords = (summary: BranchSummary) => (summary.additions ? `+${summary.additions}` : '');
export const deletionsWords = (summary: BranchSummary) => (summary.deletions ? `−${summary.deletions}` : '');

/** `13 files`, `1 file`. */
export const filesWords = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;

/**
 * What the sidebar says when GitHub cannot be asked. An unknown host may not be GitHub Enterprise, so its hint does not assume a provider. Offline reads the same as not signed in
 * for a few seconds, which is why it is a hint and not a button. A folder whose `origin` names no repository has none.
 */
export function accessHint(access: GitHubAccess | undefined, repo: GitHubRepo | undefined): string | undefined {
    if (!repo) return undefined;

    if (access === 'unsupported') return 'GitLab merge request status is unavailable';
    if (access === 'unknown_host') return 'Pull requests unavailable for this host';

    if (access === 'no_gh')
        return repo.host === 'github.com' ? 'Install gh to see pull requests' : 'GitHub pull requests unavailable';

    if (access === 'not_signed_in')
        return repo.host === 'github.com' ? 'Sign in with gh' : 'GitHub pull requests unavailable';

    return undefined;
}

/** What the hint's tooltip tells the person to do, as the daemon's own words are not shown. */
export function accessHintTitle(access: GitHubAccess | undefined, repo: GitHubRepo | undefined): string | undefined {
    if (!repo) return undefined;

    if (access === 'unsupported') return 'GitLab merge request status is unavailable';
    if (access === 'unknown_host') return 'The hosting provider could not be identified from this remote';

    if (access === 'no_gh')
        return repo.host === 'github.com'
            ? 'Install gh on the machine running the daemon to see pull requests'
            : 'If this is a GitHub Enterprise host, install gh on the machine running the daemon';

    if (access === 'not_signed_in')
        return repo.host === 'github.com'
            ? 'Run gh auth login in a terminal on the machine running the daemon'
            : `If ${repo.host} is a GitHub Enterprise host, run gh auth login --hostname ${repo.host} on the machine running the daemon`;

    return undefined;
}
