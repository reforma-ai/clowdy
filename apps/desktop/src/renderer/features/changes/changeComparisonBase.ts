import { errorMessage } from '@clowdy/lib';
import { runInAction } from 'mobx';

import { showGitFailure } from './GitFailureDialog';
import { gitFactsOf } from './gitFacts';
import { remoteActionsOf } from './RemoteActions';

import type { RootStore } from '../../stores/RootStore';
import type { PlaceFacts } from './gitFacts';

/** Keep the place and its pending state alive even when the picker is closed. */
export async function changeComparisonBase(root: RootStore, facts: PlaceFacts, baseBranch: string): Promise<void> {
    const gitFacts = gitFactsOf(root.transport);
    const remote = remoteActionsOf(facts, root.transport, () => gitFacts.refresh(facts.key));
    if (remote.busy) {
        showGitFailure('Could not change base', { message: 'Wait for the current Git operation to finish' });
        return;
    }
    const { projectId, folderId, workspaceId } = facts.key;
    const release = gitFacts.observe(facts.key);
    runInAction(() => {
        facts.changingBase = true;
    });
    try {
        const result = await root.command(
            workspaceId
                ? { type: 'workspace.setComparisonBase', projectId, workspaceId, baseBranch }
                : { type: 'project.updateFolder', projectId, folderId, settings: { baseBranch } }
        );
        if (!result.ok) throw new Error(result.error.message);
        gitFacts.refresh(facts.key);
        await facts.status.refresh();
    } catch (error) {
        showGitFailure('Could not change base', { message: errorMessage(error) });
    } finally {
        runInAction(() => {
            facts.changingBase = false;
        });
        release();
    }
}
