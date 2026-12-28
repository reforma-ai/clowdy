import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { discardWords } from './discardRules';
import { FileListCard } from './FileListCard';
import { splitPath } from './gitSummary';

import type { GitChangedFile, GitDiscardResult } from '@clowdy/protocol';

export interface DiscardDialogOptions {
    /** The file, as the place's uncommitted list has it: what happens to it follows its state. */
    file: Pick<GitChangedFile, 'path' | 'kind' | 'untracked'>;
    /** Asks the daemon to discard the file. A rejection is shown in the dialog, which stays open; a resolution closes it, and a warning of the daemon (a hook of the person's failed after the file was back) is a toast. */
    discard: () => Promise<GitDiscardResult>;
    context?: string;
}

/** Confirms the selected file, starting on Cancel. Failures stay in the dialog; a completed discard gets a short toast. */
export function openDiscardDialog({ file, discard, context }: DiscardDialogOptions): void {
    const words = discardWords(file);
    const { name } = splitPath(file.path);

    openConfirmModal(
        {
            title: words.title,
            description: context ? `${words.body} ${context}` : words.body,
            message: <FileListCard paths={[file.path]} />,
            actionsSpacing: 'edge',
            get confirmLabel() {
                return m.common_discard_changes();
            },
            cancelLabel: m.common_cancel(),
            cancelVariant: 'filled',
            destructive: true,
            initialFocus: 'cancel',
            errorIn: 'dialog',
            onConfirm: async () => {
                const { warning } = await discard();
                const title = m.desktop_git_file_discarded({ name });

                // The file is discarded all the same: only the person's own hook said no after it, which the dialog's failure line would have called a failure.
                if (warning !== undefined) toast.warning({ title, message: warning, timeout: 8000 });
                else toast.success({ message: title });
            },
        },
        { width: 420 }
    );
}

/** The most names the confirmation of several files lists; the rest are a count. */
export const DISCARD_LISTED_NAMES = 10;

export interface DiscardFilesDialogOptions {
    /** The files, as the place's uncommitted list has them, in the list's order. */
    files: readonly Pick<GitChangedFile, 'path' | 'kind' | 'untracked'>[];
    /** Every discardable file of the list, from its header: the dialog says `all changes` instead of a count. */
    all?: boolean;
    /** Asks the daemon to discard all the files, as `DiscardDialogOptions.discard` does for one. */
    discard: () => Promise<GitDiscardResult>;
}

/** What happens to the files: new ones are deleted, the others go back to the last commit. */
function discardFilesBody(files: DiscardFilesDialogOptions['files']): string {
    const added = files.filter(file => file.untracked || file.kind === 'added').length;

    if (added === 0) return m.desktop_git_discard_files_restore();
    if (added === files.length) return m.desktop_git_discard_files_new();

    return m.desktop_git_discard_files_mixed({ count: added });
}

/** Confirms several files at once, starting on Cancel, with one request for all of them. One file is the dialog of one file. */
export function openDiscardFilesDialog({ files, all, discard }: DiscardFilesDialogOptions): void {
    if (files.length === 0) return;
    if (files.length === 1 && !all) {
        openDiscardDialog({ file: files[0], discard });
        return;
    }

    const count = files.length;

    openConfirmModal(
        {
            title: all ? m.desktop_git_discard_all_changes_question() : m.desktop_git_discard_files_question({ count }),
            description: discardFilesBody(files),
            message: (
                <FileListCard
                    paths={files.slice(0, DISCARD_LISTED_NAMES).map(file => file.path)}
                    more={Math.max(0, files.length - DISCARD_LISTED_NAMES)}
                />
            ),
            actionsSpacing: 'edge',
            confirmLabel: all
                ? m.desktop_git_discard_all_changes_button()
                : m.desktop_git_discard_files_button({ count }),
            cancelLabel: m.common_cancel(),
            cancelVariant: 'filled',
            destructive: true,
            initialFocus: 'cancel',
            errorIn: 'dialog',
            onConfirm: async () => {
                const { discarded, warning } = await discard();
                const title = m.desktop_git_files_discarded({ count: discarded.length });

                if (warning !== undefined) toast.warning({ title, message: warning, timeout: 8000 });
                // Files that stopped being changed while the dialog was open were not sent: nothing done is nothing to tell.
                else if (discarded.length > 0) toast.success({ message: title });
            },
        },
        { width: 420 }
    );
}
