import { Button } from '@clowdy/components/Button';
import { ConfirmModalContent, openFormDialog } from '@clowdy/components/modals';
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
        port.preview(expectedPlace)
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
            outcome = await removalOutcome(port, preview, choice.disposition, id => sessionStorage.setItem(key, id));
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
    };
    const affected = (preview?.participants ?? []).map(chat => ({
        id: chat.chatId,
        title: chat.title,
        parentChatId: null,
    })) as unknown as Chat[];
    return (
        <ConfirmModalContent
            title="Remove worktree"
            confirmLabel={operationId ? 'Removal submitted' : 'Remove worktree'}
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
                                kind: 'plain',
                                title: '',
                                confirmLabel: 'Remove worktree',
                                notes: [],
                                stranded: false,
                            }}
                            choice={choice}
                            onChoice={setChoice}
                            count={affected.length}
                            affected={affected}
                            outsideUnarchived={0}
                            locked={busy || !!operationId}
                        />
                    )}
                    <Text variant="sm">Only clean worktrees can be removed here; the branch is kept</Text>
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
