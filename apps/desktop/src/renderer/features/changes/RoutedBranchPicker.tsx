import { Text } from '@clowdy/components/Text';
import { observer } from 'mobx-react-lite';
import { useMemo } from 'react';

import { BranchPickerView } from './BranchPicker';
import { openDeleteBranch } from './DeleteBranchDialog';
import { BranchSwitch } from './BranchSwitch';
import { selectedWorkspaceTransport } from '../../daemon/selectedWorkspaceTransport';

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
        const transport = selectedWorkspaceTransport(workspace);
        const canCreate = !!commit && !!target.operations?.includes('chat-git-branch-create');
        const canDelete =
            !!target.operations?.includes('chat-git-branch-delete-preview') &&
            !!target.operations?.includes('chat-git-branch-delete');
        const canSwitch =
            !!target.operations?.includes('chat-git-switch-local') &&
            !!target.operations?.includes('chat-git-branch-delete-preview');
        const model = new BranchSwitch(facts, transport, refresh);
        const deletion = transport;
        return { model, canCreate, canDelete, canSwitch, deletion };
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
            canSwitch={state.canSwitch}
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
