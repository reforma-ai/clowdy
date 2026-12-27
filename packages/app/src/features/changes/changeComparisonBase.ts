import * as m from '@clowdy/i18n/messages';
import { errorMessage } from '@clowdy/lib';
import { runInAction } from 'mobx';

import { displayError } from '../../shared/i18nDaemon';
import { daemonCommand } from '../../stores/daemonScope';
import { refreshFolderGit } from '../openWith';
import { showGitFailure } from './GitFailureDialog';
import { gitFactsOf } from './gitFacts';
import { remoteActionsOf } from './RemoteActions';

import type { CommandInput, Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores/RootStore';
import type { PlaceFacts } from './gitFacts';

/** Keep the place and its pending state alive even when the picker is closed. */
export async function changeComparisonBase(
    source: RootStore | Transport,
    facts: PlaceFacts,
    baseBranch: string
): Promise<void> {
    const root = 'transport' in source ? (source as RootStore) : undefined;
    const transport = root
        ? typeof root.transportFor === 'function'
            ? root.transportFor({ projectId: facts.key.projectId, workspaceId: facts.key.workspaceId })
            : root.transport
        : (source as Transport);
    const gitFacts = gitFactsOf(transport);
    const remote = root ? remoteActionsOf(facts, transport, () => gitFacts.refresh(facts.key)) : undefined;
    if (remote?.busy || facts.switching || facts.changingBase) {
        showGitFailure('Could not change base', { message: m.desktop_git_wait_for_current_operation() });
        return;
    }
    const { projectId, folderId, workspaceId } = facts.key;
    const release = gitFacts.observe(facts.key);
    runInAction(() => {
        facts.changingBase = true;
    });
    try {
        const input: CommandInput = workspaceId
            ? { type: 'workspace.setComparisonBase', projectId, workspaceId, baseBranch }
            : { type: 'project.updateFolder', projectId, folderId, settings: { baseBranch } };
        const result = root ? await daemonCommand(root, transport, input) : await transport.command(input);
        if (!result.ok) throw new Error(displayError(result.error));
        refreshFolderGit(projectId, folderId);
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
