import { Button } from '@clowdy/components/Button';
import { ConfirmModalContent, openFormDialog } from '@clowdy/components/modals';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { runInAction } from 'mobx';
import { useEffect, useMemo, useRef, useState } from 'react';

import { backends } from '../backends/backendsStore';
import { RemoveMessage } from './RemoveWorktreeDialog';
import { removalOutcome } from './removalOutcome';

import type { BackendChatWorktreeRemovalPreview, BackendChatWorktreeRemovalStatus, Chat } from '@clowdy/protocol';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { RemoveChoice } from './worktreeView';

/** Explicit entry only; backend confirms the authorized exact chat closure */
export function openWorkspaceRemoval(workspace: ChatWorkspaceScope) {
    openFormDialog({ width: 520, ariaLabel: 'Remove worktree', component: <Removal workspace={workspace} /> });
}

function Removal({ workspace }: { workspace: ChatWorkspaceScope }) {
    const { target } = workspace;
    const key = `clowdy:worktree-removal:${JSON.stringify([target.connectionId, target.backendId, target.accountId, target.machineId, target.spaceId, target.chatId])}`;
    const port = useMemo(() => target.transport.chatWorktreeRemoval?.(target.spaceId, target.chatId), [target]);
    const [operationId, setOperationId] = useState(() => sessionStorage.getItem(key) ?? undefined);
    const [previewAttempt, setPreviewAttempt] = useState(0);
    const submitted = useRef(false);
    const [preview, setPreview] = useState<BackendChatWorktreeRemovalPreview>();
    const [status, setStatus] = useState<BackendChatWorktreeRemovalStatus>();
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [choice, setChoice] = useState<RemoveChoice>({ deleteBranch: false, disposition: 'archive' });
    const [deleteOrigin, setDeleteOrigin] = useState(false);
    const expectedPlace = {
        projectId: target.projectId,
        chatId: target.bindingChatId!,
        folderId: target.place.folder.id,
        workspaceId: target.place.workspace?.id ?? null,
    };
    const accept = (result: BackendChatWorktreeRemovalStatus) => {
        if (result.id !== operationId && result.id !== preview?.operationId)
            throw new Error('Removal operation mismatch');
        setStatus(result);
        if (result.state === 'finalized') {
            runInAction(() => {
                backends.chatListRevision++;
            });
            sessionStorage.removeItem(key);
            target.checkWorkspace?.();
        }
    };
    const recover = async () => {
        if (!port || !operationId) return;
        setBusy(true);
        try {
            accept(await port.status(operationId));
            setError(undefined);
        } catch (error) {
            setError(String(error));
        } finally {
            setBusy(false);
        }
    };
    useEffect(() => {
        if (!port || !workspace.isAvailable()) return;
        if (operationId) {
            void recover();
            return;
        }
        let live = true;
        const previewMode = (['personal-origin', 'origin', 'options'] as const).find(mode =>
            target.operations?.includes(`chat-worktree-removal-${mode}-preview`)
        );
        port.preview(expectedPlace, previewMode)
            .then(value => {
                if (!live || !workspace.isAvailable()) return;
                if (JSON.stringify(value.expectedPlace) !== JSON.stringify(expectedPlace))
                    throw new Error('Workspace changed');
                setPreview(value);
            })
            .catch(error => {
                if (live) setError(String(error));
            });
        return () => {
            live = false;
        };
    }, [port, previewAttempt]);
    const confirm = async () => {
        if (
            !port ||
            !preview ||
            submitted.current ||
            operationId ||
            busy ||
            !workspace.isAvailable() ||
            preview.expiresAt <= Date.now()
        )
            throw new Error('Reopen the removal preview before continuing');
        // Retain identity before the one destructive request; never submit it again after loss
        sessionStorage.setItem(key, preview.operationId);
        submitted.current = true;
        setOperationId(preview.operationId);
        setBusy(true);
        let outcome: BackendChatWorktreeRemovalStatus | undefined;
        try {
            outcome = await removalOutcome(
                port,
                preview,
                {
                    disposition: choice.disposition,
                    ...(preview.choices?.discardRequired && { discard: true }),
                    ...(preview.choices?.deleteBranch && choice.deleteBranch && { deleteBranch: true as const }),
                    ...(preview.choices?.deleteOrigin && choice.deleteBranch && deleteOrigin && { deleteOrigin: true }),
                },
                id => sessionStorage.setItem(key, id)
            );
            accept(outcome);
        } catch (error) {
            setError(
                `Removal response unavailable: ${String(error)}. Check operation ${preview.operationId}; do not submit removal again`
            );
        } finally {
            setBusy(false);
        }
        if (outcome?.state !== 'finalized')
            throw new Error(
                `Operation ${preview.operationId} is ${outcome?.state ?? 'unknown'}; check its status without submitting again`
            );
        if (outcome.branchOutcome === 'failed' || outcome.branchOutcome === 'not-attempted')
            throw new Error('The worktree was removed, but Clowdy could not delete the branch');
        if (outcome.deleteOrigin && outcome.originOutcome !== 'deleted')
            throw new Error('The worktree was removed, but Clowdy could not delete the branch from origin');
    };
    const affected = (preview?.participants ?? []).map(chat => ({
        id: chat.chatId,
        title: chat.title,
        parentChatId: null,
    })) as unknown as Chat[];
    return (
        <ConfirmModalContent
            title="Remove worktree"
            confirmLabel={
                operationId
                    ? 'Removal submitted'
                    : preview?.choices?.discardRequired
                      ? 'Discard changes and remove worktree'
                      : 'Remove worktree'
            }
            destructive
            initialFocus="cancel"
            isConfirmDisabled={!preview || !!operationId || busy}
            errorIn="dialog"
            onConfirm={confirm}
            message={
                <>
                    {preview && (
                        <RemoveMessage
                            worktree={{ path: target.place.workspace!.path }}
                            plan={{
                                kind: preview.choices?.discardRequired ? 'discard' : 'plain',
                                title: '',
                                confirmLabel: 'Remove worktree',
                                notes: preview.choices?.discardRequired ? ['Uncommitted changes will be lost'] : [],
                                branch: preview.choices?.deleteBranch && {
                                    name: preview.choices.deleteBranch.name,
                                    selected: false,
                                    standing: 'unknown',
                                },
                                stranded: false,
                            }}
                            choice={choice}
                            onChoice={next => {
                                if (!next.deleteBranch) setDeleteOrigin(false);
                                setChoice(next);
                            }}
                            count={affected.length}
                            affected={affected}
                            outsideUnarchived={0}
                            locked={busy || !!operationId}
                        />
                    )}
                    {choice.deleteBranch && preview?.choices?.deleteOrigin && (
                        <Switch
                            size="sm"
                            isSelected={deleteOrigin}
                            onChange={setDeleteOrigin}
                            isDisabled={busy || !!operationId}
                        >
                            Remove from origin ({preview.choices.deleteOrigin.repository}:{' '}
                            {preview.choices.deleteOrigin.branch})
                        </Switch>
                    )}
                    {choice.deleteBranch && deleteOrigin && preview?.choices?.deleteOrigin?.identity === 'personal' && (
                        <Text variant="sm" color="secondary">
                            Uses the Git credentials on the enrolled machine
                        </Text>
                    )}
                    {preview && !preview.choices && (
                        <Text variant="sm">Only clean worktrees can be removed here. The branch is kept.</Text>
                    )}
                    {preview?.participants.map(chat => (
                        <Text key={`${chat.spaceId}/${chat.chatId}`} variant="sm">
                            {chat.title} ({chat.spaceId}/{chat.chatId})
                        </Text>
                    ))}
                    {!preview &&
                        status?.participants.map(chat => (
                            <Text key={`${chat.spaceId}/${chat.chatId}`} variant="sm">
                                {chat.spaceId}/{chat.chatId}
                            </Text>
                        ))}
                    {operationId && (
                        <Text variant="sm">
                            Operation {operationId}: {status?.state ?? 'Outcome unknown'}
                            {status?.progress ? `, ${status.progress}` : ''}
                        </Text>
                    )}
                    {status?.error && <Text role="alert">{status.error}</Text>}
                    {error && <Text role="alert">{error}</Text>}
                    {operationId && status?.state !== 'refused' && (
                        <Button isDisabled={busy} onPress={() => void recover()}>
                            Check removal status
                        </Button>
                    )}
                    {status?.state === 'refused' && (
                        <Button
                            isDisabled={busy}
                            onPress={() => {
                                sessionStorage.removeItem(key);
                                submitted.current = false;
                                setOperationId(undefined);
                                setPreview(undefined);
                                setStatus(undefined);
                                setError(undefined);
                                setChoice({ deleteBranch: false, disposition: 'archive' });
                                setDeleteOrigin(false);
                                setPreviewAttempt(attempt => attempt + 1);
                            }}
                        >
                            Preview removal again
                        </Button>
                    )}
                </>
            }
        />
    );
}
