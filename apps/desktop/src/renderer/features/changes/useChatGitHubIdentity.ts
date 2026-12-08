import { autorun, runInAction } from 'mobx';
import { useEffect, useLayoutEffect } from 'react';

import { useRootStore } from '../../stores';
import { backends as windowBackends } from '../backends/backendsStore';
import { gitFactsOf } from './gitFacts';
import { gitHubIdentityOf } from './gitHubIdentity';
import { setGitHubGate } from './gitHubIdentityGate';

import type { Backends } from '../backends/backendsStore';
import type { Place } from '../sidePanel/currentPlace';
import type { GitHubIdentity } from './gitHubIdentity';

/**
 * The GitHub identity of the open chat when it is a chat of a Space that this computer runs, and the gate it puts on the place: until another chat's Changes
 * is shown there, every move to GitHub of the place follows it. A local chat (and no chat) takes the gate off, so the place uses this computer's Git and `gh`.
 * A change of gate reads the place's facts again, so nothing read under the previous identity is shown under the new one.
 */
export function useChatGitHubIdentity(
    projectId: string,
    chatId: string | undefined,
    place: Place,
    backends: Backends = windowBackends
): GitHubIdentity | undefined {
    const { transport } = useRootStore();
    const link = chatId
        ? backends.worker.chats?.find(chat => chat.localChatId === chatId && chat.projectId === projectId)
        : undefined;
    const identity = link ? gitHubIdentityOf(link, backends) : undefined;
    const folderId = place.folder.id;
    const workspaceId = place.workspace?.id;

    useEffect(() => identity?.start(), [identity]);

    // A layout effect: the gate is on the place before any passive effect of the window reads the place (the facts' first read asks `gh` for its pull request).
    useLayoutEffect(() => {
        let previous = 'native';
        const key = { projectId, folderId, ...(workspaceId && { workspaceId }) };
        return autorun(() => {
            const gate = identity?.gate;
            setGitHubGate(projectId, { folderId, workspaceId }, gate);
            const shape = gate ? (gate.kind === 'team' ? `team:${gate.repository}` : 'blocked') : 'native';
            if (shape !== previous) {
                previous = shape;
                runInAction(() => gitFactsOf(transport).refresh(key));
            }
        });
    }, [identity, projectId, folderId, workspaceId, transport]);

    return identity;
}
