import { PanelEmptyState } from '@clowdy/components/Panel';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo } from 'react';

import { useWorkspaceTransport } from '../../daemon/useWorkspaceTransport';
import { BranchPicker } from './BranchPicker';
import { ChangesList } from './ChangesList';
import { ChangesToolbar } from './ChangesToolbar';
import styles from './ChangesView.module.css';
import { CommitBox } from './CommitBox';
import commitStyles from './CommitBox.module.css';
import { githubBaseName } from './changesActions';
import { placeChangesOf } from './PlaceChanges';
import { RoutedTeamGitControls } from './RoutedTeamGitControls';
import { useGitFacts, useGitFactsStore } from './useGitFacts';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

/** One scope owns all models and pending reads; no window-local Git or identity store is consulted */
export const RoutedChangesView = observer(function RoutedChangesView({ workspace }: { workspace: ChatWorkspaceScope }) {
    const transport = useWorkspaceTransport(workspace);
    const store = useGitFactsStore(workspace);
    const enabled =
        workspace.target.operations?.includes('chat-git-status') &&
        workspace.target.operations.includes('chat-git-changes');
    const facts = useGitFacts(enabled ? workspace.target.projectId : undefined, workspace.target.place, workspace);
    const state = useMemo(() => {
        const { target } = workspace;
        if (!target.operations?.includes('chat-git-status') || !target.operations.includes('chat-git-changes'))
            return undefined;
        if (!facts) return undefined;
        const writes =
            target.operations?.includes('chat-git-viewed-set') && target.operations?.includes('chat-git-viewed-clear');
        const model = placeChangesOf(transport, facts);
        const key = facts.key;
        model.readonlyTarget = true;
        model.viewedWritable = !!writes;
        return { store, key, facts, model };
    }, [workspace, transport, store, facts]);
    const refresh = useCallback(() => {
        if (state && workspace.isAvailable()) state.store.refresh(state.key);
    }, [state, workspace]);
    const generation = state?.facts.generation;
    const scope = state?.model.effectiveScope;
    useEffect(() => {
        if (state) state.model.sync(state.facts.generation);
    }, [state, generation, scope]);
    if (!state)
        return (
            <PanelEmptyState title="Changes unavailable" description="This machine does not support chat Git reads" />
        );
    const status = state.facts.status.value;
    const branch = status?.isRepository && status.head.kind === 'branch' ? status.head.name : undefined;
    return (
        <div className={styles.root}>
            <div className={styles.reading} style={{ flex: 1 }}>
                <ChangesToolbar model={state.model} />
                <BranchPicker workspace={workspace} facts={state.facts} label={branch ?? 'Detached HEAD'} />
                <div role="note">
                    Changes on {workspace.target.machineId}:{' '}
                    {workspace.target.place.workspace?.path ?? workspace.target.place.folder.path}
                </div>
                {status?.isRepository && status.origin && (
                    <RoutedTeamGitControls
                        workspace={workspace}
                        refresh={refresh}
                        head={branch}
                        base={githubBaseName(status.base)}
                    />
                )}
                <ChangesList model={state.model} place={workspace.target.place} />
            </div>
            <div className={commitStyles.workspaceRoot}>
                <CommitBox workspace={workspace} model={state.model} place={workspace.target.place} refresh={refresh} />
            </div>
        </div>
    );
});
