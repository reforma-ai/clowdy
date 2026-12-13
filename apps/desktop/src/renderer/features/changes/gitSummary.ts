import * as m from '@clowdy/i18n/messages';

import type { TextColor } from '@clowdy/components/Text';
import type { GitChangeKind, GitHubAccess, GitHubRepo, GitPullRequestState } from '@clowdy/protocol';
import type { BranchSummary } from './gitFacts';

/** How a pull request's state is worded. */
export const PULL_REQUEST_STATE_LABEL: Record<GitPullRequestState, string> = {
    get open() {
        return m.desktop_settings_copy_open();
    },
    get draft() {
        return m.desktop_settings_copy_draft();
    },
    get merged() {
        return m.desktop_workspace_merged_text();
    },
    closed: 'Closed',
};

/** What a changed file is called and drawn as: the letter of its status in the colour that status has in the lists of a tool such as this, and its name for a tooltip and a screen reader. */
export const CHANGE_KIND_VIEW: Record<GitChangeKind, { glyph: string; label: string; color: TextColor }> = {
    added: {
        glyph: 'A',
        get label() {
            return m.desktop_workspace_added();
        },
        color: 'success',
    },
    modified: { glyph: 'M', label: 'Modified', color: 'warning' },
    deleted: { glyph: 'D', label: 'Deleted', color: 'danger' },
    renamed: { glyph: 'R', label: 'Renamed', color: 'accent' },
    copied: {
        glyph: 'C',
        get label() {
            return m.common_copied();
        },
        color: 'accent',
    },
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
export const filesWords = (count: number) => m.common_file_count({ count });

/**
 * Actionable guidance when GitHub.com or a GitLab host (`provider`) cannot be asked: `gh` is missing or signed out (the default, Git and GitHub CLI), or a repository switched to the Clowdy GitHub App is not granted.
 * Other hosts cannot be identified reliably from their addresses.
 */
export function accessHint(
    access: GitHubAccess | undefined,
    repo: GitHubRepo | undefined,
    provider?: 'gitlab'
): string | undefined {
    // GitLab (any host the daemon reads as one): `glab` is missing or not signed in on the repository's host.
    if (provider === 'gitlab') {
        if (access === 'no_gh') return 'Install glab to see merge requests';
        if (access === 'not_signed_in') return 'Sign in with glab';

        return undefined;
    }

    if (repo?.host !== 'github.com') return undefined;

    if (access === 'no_gh') return 'Install gh to see pull requests';
    if (access === 'not_signed_in') return 'Sign in with gh';
    if (access === 'grant_required') return 'Grant GitHub access';

    return undefined;
}

/** What the hint's tooltip tells the person pressing it does: it opens Settings > Source control, where GitHub is set up. */
export function accessHintTitle(
    access: GitHubAccess | undefined,
    repo: GitHubRepo | undefined,
    provider?: 'gitlab'
): string | undefined {
    if (provider === 'gitlab') {
        if (access === 'no_gh') return 'Opens Settings to install GitLab CLI';
        if (access === 'not_signed_in') return `Opens Settings to sign in to ${repo?.host ?? 'GitLab'}`;

        return undefined;
    }

    if (repo?.host !== 'github.com') return undefined;

    if (access === 'no_gh') return 'Opens Settings to install GitHub CLI';
    if (access === 'not_signed_in') return 'Opens Settings to sign in to GitHub';
    if (access === 'grant_required') return 'Grant this repository to the Clowdy GitHub App';

    return undefined;
}
