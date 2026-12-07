import { useCallback } from 'react';

import { GitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { useRootStore } from '../../stores';
import { gitFactsOf, placeRef } from './gitFacts';

import type { PlaceFacts } from './gitFacts';

/** Contextual access to the repository, without requiring a visit to Settings. */
export function GitHubSetup({ facts }: { facts: PlaceFacts }) {
    const { transport } = useRootStore();
    const { key } = facts;
    const refresh = useCallback(() => gitFactsOf(transport).refresh(key), [transport, key]);
    return (
        <GitHubRepositoryAccess
            key={`${key.projectId}/${key.folderId}/${key.workspaceId ?? ''}`}
            transport={transport}
            projectId={key.projectId}
            place={placeRef(key)}
            onGranted={refresh}
            outlined
        />
    );
}
