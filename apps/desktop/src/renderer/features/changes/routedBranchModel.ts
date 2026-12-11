import { BranchSwitch } from './BranchSwitch';

import type { BackendChatExpectedPlace } from '@clowdy/protocol';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';
import type { BranchTransport } from './BranchSwitch';
import type { PlaceFacts } from './gitFacts';

/** Native-shaped UI ports; the eventual finite route adapter must supply canonical admission and negotiation */
export type RoutedBranchPorts = {
    expectedPlace: BackendChatExpectedPlace;
    getGitBranches: BranchTransport['getGitBranches'];
    switchGitBranch?: BranchTransport['switchGitBranch'];
    createGitBranch?: BranchTransport['createGitBranch'];
};

/** Prepared UI adapter only: no route names, capability claims or native transport fallback */
export function routedBranchModel(
    workspace: ChatWorkspaceScope,
    facts: PlaceFacts,
    ports: RoutedBranchPorts,
    refresh: () => void
) {
    const { target } = workspace;
    const matches = () =>
        workspace.isAvailable() &&
        target.bindingChatId !== undefined &&
        ports.expectedPlace.projectId === target.projectId &&
        ports.expectedPlace.chatId === target.bindingChatId &&
        ports.expectedPlace.folderId === target.place.folder.id &&
        ports.expectedPlace.workspaceId === (target.place.workspace?.id ?? null) &&
        facts.key.projectId === target.projectId &&
        facts.key.folderId === target.place.folder.id &&
        facts.key.workspaceId === target.place.workspace?.id;
    const guard =
        <A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
            if (!matches()) throw new Error('Workspace changed; reopen the branch picker');
            const result = await read(...args);
            if (!matches())
                throw new Error('Branch outcome unavailable after workspace change; refresh before continuing');
            return result;
        };
    let model: BranchSwitch;
    const switchGitBranch: BranchTransport['switchGitBranch'] = async (project, place, branch, create, dirtyPolicy) => {
        if (!ports.switchGitBranch) throw new Error('Routed branch switching is unavailable');
        if (create || dirtyPolicy) throw new Error('Only clean local branch switching is supported');
        if (!model.listing?.local.some(local => local.name === branch))
            throw new Error('Only an existing local branch can be selected');
        const status = facts.status.value;
        if (
            facts.status.loading ||
            facts.status.stale ||
            status?.isRepository !== true ||
            status.merging ||
            status.rebasing ||
            status.entries.length > 0
        )
            throw new Error('Refresh, commit or discard the changes before switching');
        return guard(ports.switchGitBranch)(project, place, branch);
    };
    model = new BranchSwitch(
        facts,
        {
            getGitBranches: guard(ports.getGitBranches),
            switchGitBranch,
            ...(ports.createGitBranch && { createGitBranch: guard(ports.createGitBranch) }),
        },
        () => {
            if (matches()) refresh();
        }
    );
    return model;
}
