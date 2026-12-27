import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { branchNameProblem } from '@clowdy/protocol';
import { useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { messageWithPart } from '../../shared/messageWithPart';
import { gitFactsOf } from '../changes/gitFacts';
import { branchPrefix } from '../chats/branchPrefix';
import { refreshFolderGit } from '../openWith';
import styles from './ManageWorktrees.module.css';

import type { CommandResult, CreatedWorktree, FolderId, ProjectId } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

interface CreateWorktreeOptions {
    root: RootStore;
    projectId: ProjectId;
    /** The device whose folder gets the worktree, when the caller shows one device's list. */
    daemonId?: string;
    folderId: FolderId;
    reload?: () => Promise<void>;
    moveChat?: (branchName: string, branchPrefix: string) => Promise<CommandResult>;
}

export function openCreateWorktree(props: CreateWorktreeOptions): void {
    openFormDialog({ width: 420, component: <CreateWorktreeForm {...props} /> });
}

function CreateWorktreeForm({ root, projectId, daemonId, folderId, reload, moveChat }: CreateWorktreeOptions) {
    const { modal } = useModalContext();
    const [name, setName] = useState('');
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<string>();
    const branchName = name.trim();
    const problem = branchName === '' ? undefined : branchNameProblem(branchName);
    const prefix = branchPrefix.value;
    const branch = branchName && !problem ? `${prefix}/${branchName}` : undefined;

    const submit = async () => {
        if (!branchName || problem || pending) return;

        setFailure(undefined);
        setPending(true);
        if (moveChat) modal.setDismissable(false);

        const result = await (moveChat
            ? moveChat(branchName, prefix)
            : root.command(
                  { type: 'workspace.create', projectId, folderId, branchName, branchPrefix: prefix },
                  daemonId
              ));
        const created = !result.ok
            ? (result.error.details as { createdWorktree?: CreatedWorktree } | undefined)?.createdWorktree
            : undefined;

        if (result.ok || created) {
            refreshFolderGit(projectId, folderId);
            gitFactsOf(root.transportFor({ projectId, daemonId })).refreshFolder({ projectId, folderId });
        }

        await reload?.();
        setPending(false);
        if (moveChat) modal.setDismissable(true);

        if (!result.ok) {
            const reason = displayError(result.error);
            setFailure(
                created
                    ? m.desktop_conversation_worktree_created_move_failed({ branch: created.branch, reason })
                    : reason
            );
            return;
        }

        const { warning, branch: createdBranch } = result.data as CreatedWorktree;
        const title = moveChat
            ? m.desktop_conversation_moved_to_place({ place: createdBranch })
            : warning
              ? m.desktop_workspace_worktree_created()
              : m.desktop_workspace_worktree_ready();

        if (warning) toast.warning({ title, message: warning });
        else toast.success({ title });

        modal.cancel();
    };

    return (
        <DialogLayout
            title={m.desktop_workspace_new_worktree()}
            description={moveChat ? m.desktop_conversation_new_worktree_from_current_checkout() : undefined}
            onSubmit={() => void submit()}
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_workspace_worktree_name()}</FormField.Label>
                <FormField.Description>
                    {messageWithPart(
                        value =>
                            branch
                                ? m.desktop_settings_worktree_named_branch({ branch: value })
                                : m.desktop_settings_worktree_branch_prefix({ prefix: value }),
                        <span className={styles.branchName}>{branch || `${prefix}/`}</span>
                    )}{' '}
                    {m.desktop_worktree_prefix_path()}
                </FormField.Description>
                <Input
                    type="text"
                    aria-label={m.desktop_workspace_worktree_name()}
                    value={name}
                    onChange={value => {
                        setName(value);
                        setFailure(undefined);
                    }}
                    isDisabled={pending}
                    isInvalid={problem !== undefined}
                    autoFocus
                />
                {problem && <FormField.Error>{problem}</FormField.Error>}
            </FormField>
            {failure && (
                <Alert color="danger">
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription className="select-text">{failure}</AlertDescription>
                </Alert>
            )}
            {/* No Cancel: the window's close button, Escape and a click outside already close it. */}
            <Button
                type="submit"
                color="contrast"
                fullWidth
                isDisabled={!branchName || !!problem}
                isPending={pending}
                spinnerPlacement="start"
            >
                {pending
                    ? m.desktop_workspace_preparing_worktree_text()
                    : moveChat
                      ? m.desktop_conversation_create_worktree_and_move()
                      : m.desktop_workspace_create_worktree_text()}
            </Button>
        </DialogLayout>
    );
}
