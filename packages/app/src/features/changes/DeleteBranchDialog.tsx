import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { openConfirmModal } from '@clowdy/components/modals';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as localizedMessages from '@clowdy/i18n/messages';
import { AttentionCircle, Trash } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { useState } from 'react';

import { refreshFolderGit } from '../openWith';
import { gitFactsOf, placeRef } from './gitFacts';

import type { GitBranchDeletePreview } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { BranchSwitch } from './BranchSwitch';

interface DeleteChoice {
    origin: boolean;
}

function DeleteMessage({ preview, choice }: { preview: GitBranchDeletePreview; choice: DeleteChoice }) {
    const [origin, setOrigin] = useState(choice.origin);
    const { localCommit, localUnmerged, originCommit, originUnmerged, switchTo } = preview;
    const warnAboutOrigin = origin && originUnmerged;
    const unmergedBranches = localUnmerged
        ? warnAboutOrigin
            ? localizedMessages.desktop_settings_branch_both_unmerged()
            : localizedMessages.desktop_settings_branch_local_unmerged()
        : localizedMessages.desktop_settings_branch_origin_unmerged();

    return (
        <Box gap="lg">
            {localCommit && switchTo && (
                <Text color="secondary" variant="md">
                    {localizedMessages.desktop_settings_branch_delete_switch({ branch: switchTo })}
                </Text>
            )}
            {!localCommit && (
                <Text color="secondary" variant="md">
                    {localizedMessages.desktop_git_remote_delete_desc()}
                </Text>
            )}
            {localCommit && originCommit && (
                <Switch
                    size="sm"
                    isSelected={origin}
                    onChange={value => {
                        choice.origin = value;
                        setOrigin(value);
                    }}
                >
                    {localizedMessages.desktop_git_remote_delete()}
                </Switch>
            )}
            {(localUnmerged || warnAboutOrigin) && (
                <Alert color="warning" role="status">
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>{unmergedBranches}</AlertDescription>
                </Alert>
            )}
        </Box>
    );
}

/** Confirm precisely the branch and tips that the daemon inspected. Reopen after any refusal to get a fresh preview. */
export async function openDeleteBranch(
    model: BranchSwitch,
    transport: Pick<Transport, 'deleteGitBranch'>,
    branch: string,
    remote: boolean,
    isCurrent: () => boolean,
    options?: { localOnly?: boolean; refresh?: () => void; canConfirm?: () => boolean; context?: string }
): Promise<void> {
    const { key } = model.facts;
    const place = placeRef(key);
    const display = remote ? `origin/${branch}` : branch;
    const failure = (error: unknown) =>
        toast.error({
            title: localizedMessages.desktop_git_delete_branch_failed(),
            message: `${errorMessage(error)} — reopen the branch menu to try again`,
            timeout: 0,
        });

    try {
        if (options?.localOnly && remote) throw new Error(localizedMessages.desktop_git_remote_delete_unavailable());
        const preview = await transport.deleteGitBranch(key.projectId, place, {
            action: 'preview',
            branch,
            ...(remote && { remote: true }),
        });
        if (!isCurrent()) return;

        if (preview.state !== 'preview' || preview.branch !== branch)
            throw new Error(localizedMessages.desktop_git_branch_inspect_failed());
        if (preview.blocked) throw new Error(preview.blocked);
        if (remote ? preview.localCommit || !preview.originCommit : !preview.localCommit)
            throw new Error(localizedMessages.desktop_git_branch_inspect_failed());
        if (model.busy) throw new Error(localizedMessages.desktop_git_branch_operation_busy());

        if (options?.localOnly && preview.switchTo)
            throw new Error(localizedMessages.desktop_git_delete_checked_out_unavailable());
        const choice = { origin: remote };
        const shown = options?.localOnly ? { ...preview, originCommit: undefined, originUnmerged: undefined } : preview;
        openConfirmModal(
            {
                title: localizedMessages.desktop_settings_branch_delete_title({ branch: display }),
                message: (
                    <>
                        <DeleteMessage preview={shown} choice={choice} />
                        {options?.context && (
                            <Text variant="sm" color="secondary">
                                {options.context}
                            </Text>
                        )}
                    </>
                ),
                confirmLabel: localizedMessages.desktop_settings_branch_delete_action(),
                cancelVariant: 'filled',
                destructive: true,
                initialFocus: 'cancel',
                onConfirm: () => {
                    const progress = toast.progress({
                        title: localizedMessages.desktop_settings_branch_delete_pending({ branch: display }),
                        icon: Trash,
                        total: 1,
                        initialValue: null,
                        format: () =>
                            choice.origin && preview.localCommit
                                ? localizedMessages.desktop_settings_branch_delete_both_pending()
                                : choice.origin
                                  ? localizedMessages.desktop_settings_branch_delete_origin_pending()
                                  : localizedMessages.desktop_settings_branch_delete_local_pending(),
                    });
                    void (async () => {
                        try {
                            if (options?.canConfirm && !options.canConfirm())
                                throw new Error(localizedMessages.desktop_git_workspace_changed_reopen());
                            if (model.busy) throw new Error(localizedMessages.desktop_git_branch_operation_busy());
                            const result = await model.around(undefined, () =>
                                transport.deleteGitBranch(key.projectId, place, {
                                    action: 'delete',
                                    branch,
                                    ...(preview.localCommit && { localCommit: preview.localCommit }),
                                    ...(preview.localCommit && preview.localUnmerged && { localUnmerged: true }),
                                    ...(choice.origin &&
                                        preview.originCommit && { originCommit: preview.originCommit }),
                                    ...(choice.origin &&
                                        preview.originCommit &&
                                        preview.originUnmerged && {
                                            originUnmerged: true,
                                        }),
                                    ...(preview.switchTo && { switchTo: preview.switchTo }),
                                })
                            );
                            if (result.state !== 'done')
                                throw new Error(localizedMessages.desktop_git_delete_branch_failed());
                            if (result.warning) toast.warning({ message: result.warning, timeout: 0 });
                            else
                                toast.success({
                                    message: localizedMessages.desktop_git_deleted_branch({ name: display }),
                                });
                        } catch (error) {
                            failure(error);
                        } finally {
                            if (options?.refresh) options.refresh();
                            else {
                                refreshFolderGit(key.projectId, key.folderId);
                                gitFactsOf(transport as Transport).refreshFolder(key);
                            }
                            void model.load();
                            progress.close();
                        }
                    })();
                },
            },
            { width: 440 }
        );
    } catch (error) {
        if (!isCurrent()) return;
        failure(error);
        void model.load();
    }
}
