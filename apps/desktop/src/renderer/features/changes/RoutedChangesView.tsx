import { PanelEmptyState } from '@clowdy/components/Panel';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo } from 'react';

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
        const reads = target.transport.chatGitReads?.(target.spaceId, target.chatId);
        if (!reads) return undefined;
        const refuse = async (): Promise<never> => {
            throw new Error('Routed Git actions are unavailable');
        };
        const guarded = Object.fromEntries(
            Object.entries(reads).map(([name, read]) => [
                name,
                async (...args: unknown[]) => {
                    if (!workspace.isAvailable()) return refuse();
                    const result = await (read as (...values: unknown[]) => Promise<unknown>)(...args);
                    if (!workspace.isAvailable()) return refuse();
                    return result;
                },
            ])
        ) as typeof reads;
        const canMark =
            target.bindingChatId &&
            target.operations?.includes('chat-git-viewed-set') &&
            target.operations?.includes('chat-git-viewed-clear');
        const writes = canMark
            ? target.transport.chatGitViewedWrites?.(target.spaceId, target.chatId, {
                  projectId: target.projectId,
                  chatId: target.bindingChatId!,
                  folderId: target.place.folder.id,
                  workspaceId: target.place.workspace?.id ?? null,
              })
            : undefined;
        const guardWrite =
            <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
            async (...args: A): Promise<R> => {
                if (!workspace.isAvailable()) return refuse();
                const result = await write(...args);
                if (!workspace.isAvailable()) return refuse();
                return result;
            };
        const transport = {
            ...guarded,
            getGitPullRequest: refuse,
            setGitViewed: writes ? guardWrite(writes.setGitViewed) : refuse,
            clearGitViewed: writes ? guardWrite(writes.clearGitViewed) : refuse,
        };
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
