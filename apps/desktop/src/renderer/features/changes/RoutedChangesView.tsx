import { PanelEmptyState } from '@clowdy/components/Panel';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo } from 'react';

import { ChangesList } from './ChangesList';
import { ChangesToolbar } from './ChangesToolbar';
import styles from './ChangesView.module.css';
import { GitFacts } from './gitFacts';
import { PlaceChanges } from './PlaceChanges';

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
        const transport = { ...guarded, getGitPullRequest: refuse, setGitViewed: refuse, clearGitViewed: refuse };
        const store = new GitFacts(transport);
        const key = {
            projectId: target.projectId,
            folderId: target.place.folder.id,
            ...(target.place.workspace && { workspaceId: target.place.workspace.id }),
        };
        const facts = store.of(key);
        const model = new PlaceChanges(facts, transport);
        model.readonlyTarget = true;
        return { store, key, facts, model };
    }, [workspace]);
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
    return (
        <div className={styles.root}>
            <div className={styles.reading} style={{ flex: 1 }}>
                <ChangesToolbar model={state.model} />
                <div role="note">
                    Read-only changes on {workspace.target.machineId}:{' '}
                    {workspace.target.place.workspace?.path ?? workspace.target.place.folder.path}
                </div>
                <ChangesList model={state.model} place={workspace.target.place} />
            </div>
        </div>
    );
});
