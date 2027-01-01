import { Box } from '@clowdy/components/Box';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';
import { openCommitAuthorForm } from '../settings/commitAuthor/CommitAuthorForm';
import { FileListCard } from './FileListCard';
import { GitHubAccessActions } from './GitHubAccessActions';

import type { Transport } from '../../daemon/transport';
import type { RemoteActions } from './RemoteActions';

/** Extract unique blocking local paths from a daemon git error payload. */
export function overwrittenFilesOf(details: unknown): string[] {
    const paths =
        details && typeof details === 'object' && 'overwrittenFiles' in details ? details.overwrittenFiles : undefined;
    return Array.isArray(paths) ? [...new Set(paths.filter((path): path is string => typeof path === 'string'))] : [];
}

/** Show the result of one operation; closing it does not repeat the operation. */
export function showGitFailure(
    title: string,
    failure: { message: string; hint?: string; details?: unknown },
    retry?: () => void,
    transport?: Transport
) {
    const { details } = failure;
    const files = overwrittenFilesOf(details);

    const addAuthor =
        transport &&
        details &&
        typeof details === 'object' &&
        'reason' in details &&
        details.reason === 'commit_author_missing'
            ? () => openCommitAuthorForm({ transport })
            : undefined;
    const action = addAuthor ?? retry;

    openConfirmModal(
        {
            title,
            message: (
                <Box gap="sm">
                    <Text variant="md" color="secondary" select="text" wrap="anywhere">
                        {displayError(failure)}
                    </Text>
                    {files.length > 0 && <FileListCard paths={files} />}
                    <GitHubAccessActions details={failure.details} transport={transport} />
                    {failure.hint && (
                        <Text variant="sm" color="secondary" select="text" wrap="anywhere">
                            {failure.hint}
                        </Text>
                    )}
                </Box>
            ),
            confirmLabel: addAuthor
                ? m.desktop_commit_author_add_details()
                : retry
                  ? m.desktop_workspace_retry_sync_text()
                  : m.common_close(),
            confirmColor: 'contrast',
            cancelLabel: m.common_close(),
            showCancel: !!action,
            initialFocus: retry && !addAuthor ? 'cancel' : 'confirm',
            errorIn: 'dialog',
            onConfirm: () => action?.(),
        },
        { width: 480 }
    );
}

/** Retry only the branch that failed, and explain when the checkout is busy. */
export function retryGitSync(remote: RemoteActions, branch: string): void {
    if (remote.facts.switching || remote.facts.creatingPullRequest) {
        throw new Error(m.desktop_git_checkout_busy());
    }
    void remote.sync({ branch });
}
