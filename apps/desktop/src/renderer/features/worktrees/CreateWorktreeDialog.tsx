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
import { branchPrefix } from '../chats/branchPrefix';
import { refreshFolderGit } from '../openWith';
import styles from './ManageWorktrees.module.css';

import type { CreatedWorktree, FolderId, ProjectId } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

interface CreateWorktreeOptions {
    root: RootStore;
    projectId: ProjectId;
    folderId: FolderId;
    reload: () => Promise<void>;
}

export function openCreateWorktree(props: CreateWorktreeOptions): void {
    openFormDialog({ width: 420, component: <CreateWorktreeForm {...props} /> });
}

function CreateWorktreeForm({ root, projectId, folderId, reload }: CreateWorktreeOptions) {
    const { modal } = useModalContext();
    const [name, setName] = useState('');
    const [pending, setPending] = useState(false);
    const [failure, setFailure] = useState<{ message: string }>();
    const branchName = name.trim();
    const problem = branchName === '' ? undefined : branchNameProblem(branchName);
    const prefix = branchPrefix.value;
    const branch = branchName && !problem ? `${prefix}/${branchName}` : undefined;

    const submit = async () => {
        if (!branchName || problem || pending) return;

        setFailure(undefined);
        setPending(true);

        const result = await root.command({
            type: 'workspace.create',
            projectId,
            folderId,
            branchName,
            branchPrefix: branchPrefix.value,
        });

        if (result.ok) refreshFolderGit(projectId, folderId);

        await reload();
        setPending(false);

        if (!result.ok) {
            setFailure(result.error);

            return;
        }

        const { warning } = result.data as CreatedWorktree;

        if (warning)
            toast.warning({
                get title() {
                    return m.desktop_workspace_worktree_created();
                },
                message: warning,
            });
        else
            toast.success({
                get title() {
                    return m.desktop_workspace_worktree_ready();
                },
            });

        modal.cancel();
    };

    return (
        <DialogLayout title={m.desktop_workspace_new_worktree()} onSubmit={() => void submit()}>
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_workspace_worktree_name()}</FormField.Label>
                <FormField.Description>
                    {branch ? (
                        <>
                            Creates a separate Git branch named <span className={styles.branchName}>{branch}</span>.{' '}
                        </>
                    ) : (
                        <>
                            Creates a separate Git branch with the prefix{' '}
                            <span className={styles.branchName}>{prefix}/</span>.{' '}
                        </>
                    )}
                    Change the prefix in Settings → Worktrees → Branch prefix.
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
                    <AlertDescription className="select-text">{displayError(failure)}</AlertDescription>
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
                {pending ? m.desktop_workspace_preparing_worktree_text() : m.desktop_workspace_create_worktree_text()}
            </Button>
        </DialogLayout>
    );
}
