import { useCallback } from 'react';

import { type GitHubAccessController, GitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useRootStore } from '../../stores';
import { gitFactsOf, placeRef } from './gitFacts';

import type { ReactNode } from 'react';
import type { PlaceFacts } from './gitFacts';

/**
 * How the Changes tab reaches the repository on GitHub, in context. Git and GitHub CLI are the default, and then `children` is what shows (the GitHub CLI setup note, when `gh` is missing or
 * signed out). A repository the person switched to the Clowdy GitHub App shows its grant and the way back instead.
 */
export function GitHubAccessCard({
    facts,
    children,
    controller,
}: {
    facts: PlaceFacts;
    children?: ReactNode;
    controller?: GitHubAccessController;
}) {
    const { transport } = useRootStore();
    const { key } = facts;
    const refresh = useCallback(() => gitFactsOf(transport).refresh(key), [transport, key]);
    return (
        <GitHubRepositoryAccess
            key={`${key.projectId}/${key.folderId}/${key.workspaceId ?? ''}`}
            transport={transport}
            projectId={key.projectId}
            place={placeRef(key)}
            onAccessChanged={refresh}
            controller={controller}
            outlined
        >
            {children}
        </GitHubRepositoryAccess>
    );
}
