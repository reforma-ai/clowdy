import { autorun, runInAction } from 'mobx';
import { createContext, use, useEffect } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { backends as windowBackends } from '../backends/backendsStore';
import { gitFactsOf } from './gitFacts';
import { type ChatGitHubTarget, gitHubIdentityOf } from './gitHubIdentity';
import { type GitHubGate, gitHubGateForChat, gitHubGateOf, withIssuingChat } from './gitHubIdentityGate';

import type { Backends } from '../backends/backendsStore';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceFacts } from './gitFacts';
import type { GitHubIdentity } from './gitHubIdentity';

/** The chat whose Changes the components below show: their actions are that chat's. */
export const IssuingChatContext = createContext<string | undefined>(undefined);

/** The chat the Changes tab acts for, and a way to run an action as that chat's. */
export function useIssuingChat(): { chatId: string | undefined; issue: <T>(work: () => T) => T } {
    const chatId = use(IssuingChatContext);
    return { chatId, issue: work => withIssuingChat(chatId, work) };
}

/** The gate of the shown chat's actions in the place of `facts`. */
export function useActionGate(facts: PlaceFacts): GitHubGate | undefined {
    const chatId = use(IssuingChatContext);
    const { key } = facts;
    return gitHubGateForChat(key.projectId, chatId, { folderId: key.folderId, workspaceId: key.workspaceId });
}

const shapeOf = (gate: GitHubGate | undefined) =>
    !gate || gate.kind === 'personal' ? 'native' : gate.kind === 'team' ? `team:${gate.repository}` : 'blocked';

/**
 * The GitHub identity of the open chat when it belongs to a Space-linked project. The place's facts are read again whenever
 * what its shared reads may ask `gh` changes, so nothing read under one answer is kept under another.
 */
export function useChatGitHubIdentity(
    projectId: string,
    chatId: string | undefined,
    place: Place,
    backends: Backends = windowBackends,
    binding?: { backendId: string; spaceId: string; machineId: string }
): GitHubIdentity | undefined {
    const transport = usePlaceTransport();
    const link = binding ?? backends.linkOf(projectId);
    const machineId =
        binding?.machineId ??
        (link ? backends.worker.memberships.find(m => m.backendId === link.backendId)?.machineId : undefined);
    const target: ChatGitHubTarget | undefined =
        chatId && link && machineId !== undefined
            ? {
                  chatId,
                  projectId,
                  backendId: link.backendId,
                  spaceId: link.spaceId,
                  machineId,
                  folderId: place.folder.id,
                  transport,
              }
            : undefined;
    const identity = target ? gitHubIdentityOf(target, backends) : undefined;
    const folderId = place.folder.id;
    const workspaceId = place.workspace?.id;

    useEffect(() => identity?.start(), [identity]);

    useEffect(() => {
        const key = { projectId, folderId, ...(workspaceId && { workspaceId }) };
        let previous: string | undefined;
        return autorun(() => {
            const shape = shapeOf(gitHubGateOf(projectId, { folderId, workspaceId }));
            if (previous !== undefined && shape !== previous) runInAction(() => gitFactsOf(transport).refresh(key));
            previous = shape;
        });
    }, [projectId, folderId, workspaceId, transport]);

    return identity;
}
