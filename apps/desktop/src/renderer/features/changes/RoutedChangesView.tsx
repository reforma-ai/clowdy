import { PanelEmptyState } from '@clowdy/components/Panel';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo } from 'react';

import { selectedWorkspaceTransport } from '../../daemon/selectedWorkspaceTransport';
import { ChangesList } from './ChangesList';
import { ChangesToolbar } from './ChangesToolbar';
import styles from './ChangesView.module.css';
import { githubBaseName } from './changesActions';
import { GitFacts } from './gitFacts';
import { PlaceChanges } from './PlaceChanges';
import { RoutedBranchPicker } from './RoutedBranchPicker';
import { RoutedCommitBox } from './RoutedCommitBox';
import { RoutedTeamGitControls } from './RoutedTeamGitControls';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

/** One scope owns all models and pending reads; no window-local Git or identity store is consulted */
export const RoutedChangesView = observer(function RoutedChangesView({ workspace }: { workspace: ChatWorkspaceScope }) {
    const state = useMemo(() => {
        const { target } = workspace;
        if (!target.operations?.includes('chat-git-status') || !target.operations.includes('chat-git-changes'))
            return undefined;
        const transport = selectedWorkspaceTransport(workspace);
        const writes =
            target.operations?.includes('chat-git-viewed-set') && target.operations?.includes('chat-git-viewed-clear');
        const store = new GitFacts(transport);
        const key = {
            projectId: target.projectId,
            folderId: target.place.folder.id,
            ...(target.place.workspace && { workspaceId: target.place.workspace.id }),
        };
        const facts = store.of(key);
        const model = new PlaceChanges(facts, transport);
        model.readonlyTarget = true;
        model.viewedWritable = !!writes;
        return { store, key, facts, model };
    }, [workspace]);
    const refresh = useCallback(() => {
        if (state && workspace.isAvailable()) state.store.refresh(state.key);
    }, [state, workspace]);
    useEffect(() => state?.store.observe(state.key), [state]);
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
                <RoutedBranchPicker workspace={workspace} facts={state.facts} refresh={refresh} />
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
            <RoutedCommitBox workspace={workspace} model={state.model} refresh={refresh} />
        </div>
    );
});
