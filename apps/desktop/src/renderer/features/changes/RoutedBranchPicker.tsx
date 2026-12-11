import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useMemo } from 'react';

import { BranchPickerView } from './BranchPicker';
import { openDeleteBranch } from './DeleteBranchDialog';
import { routedBranchModel } from './routedBranchModel';

import type { Transport } from '../../daemon/transport';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { PlaceFacts } from './gitFacts';

export const RoutedBranchPicker = observer(function RoutedBranchPicker({
    workspace,
    facts,
    refresh,
}: {
    workspace: ChatWorkspaceScope;
    facts: PlaceFacts;
    refresh: () => void;
}) {
    const status = facts.status.value;
    const head = status?.isRepository ? status.head : undefined;
    const commit = head && head.kind !== 'unborn' ? head.commit : undefined;
    const state = useMemo(() => {
        const { target } = workspace;
        if (!target.bindingChatId || !target.operations?.includes('chat-git-branches')) return undefined;
        const expectedPlace = {
            projectId: target.projectId,
            chatId: target.bindingChatId,
            folderId: target.place.folder.id,
            workspaceId: target.place.workspace?.id ?? null,
        };
        const reads = target.transport.chatGitReads?.(target.spaceId, target.chatId);
        const writes = target.transport.chatBranchWrites?.(target.spaceId, target.chatId, expectedPlace, commit ?? '');
        if (!reads || !writes) return undefined;
        const canCreate = !!commit && !!target.operations?.includes('chat-git-branch-create');
        const canDelete =
            !!target.operations?.includes('chat-git-branch-delete-preview') &&
            !!target.operations?.includes('chat-git-branch-delete');
        const available = () => workspace.isAvailable();
        const guard =
            <A extends unknown[], R>(action: (...args: A) => Promise<R>) =>
            async (...args: A): Promise<R> => {
                if (!available()) throw new Error('Workspace changed; reopen the branch picker');
                const result = await action(...args);
                if (!available())
                    throw new Error(
                        'Branch outcome is uncertain after workspace disconnection; refresh before continuing'
                    );
                return result;
            };
        const model = routedBranchModel(
            workspace,
            facts,
            {
                expectedPlace,
                getGitBranches: reads.getGitBranches,
                ...(canCreate && {
                    createGitBranch: guard(async (...args: Parameters<Transport['createGitBranch']>) => {
                        if (facts.status.loading || facts.status.stale)
                            throw new Error('Refresh before creating a branch');
                        return writes.createGitBranch(...args);
                    }),
                }),
            },
            refresh
        );
        const deletion = {
            deleteGitBranch: guard(async (...args: Parameters<Transport['deleteGitBranch']>) => {
                if (!canDelete) throw new Error('Branch deletion unavailable');
                return writes.deleteGitBranch(...args);
            }),
        };
        return { model, canCreate, canDelete, deletion };
    }, [workspace, facts, commit, refresh]);
    if (!state)
        return (
            <Text variant="xs" color="secondary">
                Branch actions unavailable on this machine
            </Text>
        );
    return (
        <BranchPickerView
            facts={facts}
            model={state.model}
            label={head?.kind === 'branch' || head?.kind === 'unborn' ? head.name : 'Detached HEAD'}
            createOnly
            canCreate={state.canCreate}
            canDeleteLocal={state.canDelete}
            deleteBranch={(branch, remote, isCurrent) =>
                openDeleteBranch(state.model, state.deletion, branch, remote, isCurrent, {
                    localOnly: true,
                    refresh,
                    canConfirm: () => workspace.isAvailable(),
                    context: `Machine ${workspace.target.machineId}, worktree ${workspace.target.place.workspace?.path ?? workspace.target.place.folder.path}`,
                })
            }
        />
    );
});
