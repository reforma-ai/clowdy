import { Box } from '@clowdy/components/Box';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';
import { GitHubAccessActions } from './GitHubAccessActions';

import type { Transport } from '../../daemon/transport';
import type { RemoteActions } from './RemoteActions';

/** Show the result of one operation; closing it does not repeat the operation. */
export function showGitFailure(
    title: string,
    failure: { message: string; hint?: string; details?: unknown },
    retry?: () => void,
    transport?: Transport
) {
    const { details } = failure;
    const paths =
        details && typeof details === 'object' && 'overwrittenFiles' in details ? details.overwrittenFiles : undefined;
    const files = Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [];

    openConfirmModal(
        {
            title,
            message: (
                <Box gap="sm">
                    <Text variant="md" color="secondary" select="text" wrap="anywhere">
                        {displayError(failure)}
                    </Text>
                    {files.length > 0 && (
                        <Text variant="code" select="text" wrap="anywhere" whitespace="pre-wrap">
                            {files.join('\n')}
                        </Text>
                    )}
                    <GitHubAccessActions details={failure.details} transport={transport} />
                    {failure.hint && (
                        <Text variant="sm" color="secondary" select="text" wrap="anywhere">
                            {failure.hint}
                        </Text>
                    )}
                </Box>
            ),
            confirmLabel: retry ? m.desktop_workspace_retry_sync_text() : m.common_close(),
            cancelLabel: m.common_close(),
            showCancel: !!retry,
            initialFocus: retry ? 'cancel' : 'confirm',
            errorIn: 'dialog',
            onConfirm: () => retry?.(),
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
