import * as m from '@clowdy/i18n/messages';
import { formatFileSize } from '@clowdy/lib';

import type { TextColor } from '@clowdy/components/Text';
import type { GitChangedFile, GitChangeKind, GitPullRequestState } from '@clowdy/protocol';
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
    get closed() {
        return m.desktop_git_pull_request_closed();
    },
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
    modified: {
        glyph: 'M',
        get label() {
            return m.desktop_git_change_modified();
        },
        color: 'warning',
    },
    deleted: {
        glyph: 'D',
        get label() {
            return m.desktop_git_change_deleted();
        },
        color: 'danger',
    },
    renamed: {
        glyph: 'R',
        get label() {
            return m.desktop_git_change_renamed();
        },
        color: 'accent',
    },
    copied: {
        glyph: 'C',
        get label() {
            return m.common_copied();
        },
        color: 'accent',
    },
    typechange: {
        glyph: 'T',
        get label() {
            return m.desktop_git_change_type_changed();
        },
        color: 'secondary',
    },
    conflicted: {
        glyph: 'U',
        get label() {
            return m.desktop_git_change_conflicted();
        },
        color: 'danger',
    },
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

/** Formatted byte size for a binary file (`18 KB`, `1.4 MB`), or `Binary` when size is unavailable. */
export const binarySizeLabel = (file: Pick<GitChangedFile, 'size'>): string =>
    file.size !== undefined ? formatFileSize(file.size) : m.desktop_conversation_binary();
