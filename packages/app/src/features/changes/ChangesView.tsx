import { SplitView, type SplitViewColumn } from '@clowdy/components/SplitView';
import * as m from '@clowdy/i18n/messages';
import { Vsc } from '@clowdy/icons/14';
import { useBackLayer } from '@clowdy/lib/backLayers';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { turnScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useMemo, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useFolderGit } from '../openWith';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { ChangesList, type ChangesListHandle } from './ChangesList';
import { ChangesSidebar } from './ChangesSidebar';
import { ChangesToolbar } from './ChangesToolbar';
import styles from './ChangesView.module.css';
import { resolveRemoteRepository } from './forgeWords';
import { CHANGES_READING_MIN_WIDTH, CHANGES_SIDEBAR_MIN_WIDTH } from './layout';
import { placeChangesOf } from './PlaceChanges';
import { changesSidebarLayout } from './sidebarLayout';
import { useGitFacts } from './useGitFacts';

import type { Chat, ProjectId } from '@clowdy/protocol';
import type { Place } from '../sidePanel/currentPlace';

/**
 * The tab's view of one place that is ready: the diffs at the left and, at their right on an edge to drag, the sidebar; the edge and the sidebar's visibility are the window's
 * choice, as the file tree's are. Where there is room for one of them it opens on the diffs, and a press on a file in the sidebar comes back to them.
 */
type ChangesViewProps = {
    projectId: ProjectId;
    place: Place;
    chat?: Pick<Chat, 'id' | 'lastRun'>;
};

export function ChangesView(props: ChangesViewProps) {
    return <NativeChangesView {...props} />;
}

const NativeChangesView = observer(function NativeChangesView({ projectId, place, chat }: ChangesViewProps) {
    const transport = usePlaceTransport();
    const facts = useGitFacts(projectId, place);
    const git = useFolderGit(projectId, place.folder.id, place.workspace);
    const repository = resolveRemoteRepository(git, facts?.provider);
    const model = useMemo(() => (facts ? placeChangesOf(transport, facts) : undefined), [transport, facts]);
    const list = useRef<ChangesListHandle>(null);
    const [front, setFront] = useState<SplitViewColumn>('main');
    useBackLayer(useCompactScreen() && front === 'sidebar', () => setFront('main'));
    const generation = facts?.generation;
    const scope = model?.effectiveScope;
    // What the open chat's latest run changed is one of the scopes: the tab is told which, since the place's view is shared by the chats that work in it.
    const { id: chatId, lastRun } = chat ?? {};
    // A chat of a Space reaches GitHub with the identity picked for it, which the sidebar shows and every move to GitHub of the place follows.
    const runScope = lastRun && turnScope(lastRun.startTree, lastRun.endTree);
    const wanted = model?.revealRequest;
    const listed = model?.changes?.files;

    // The facts read the place when this is the first to look at it, which starts a round: the list is read once, for that round, and not before it.
    useEffect(() => {
        if (!model) return;

        model.sync(model.facts.generation);
        // The uncommitted files too, whichever scope is shown: `Discard changes…` on a diff card is offered by that list, which the commit box reads only while the sidebar is shown.
        model.syncUncommitted(model.facts.generation);
    }, [model, scope, generation]);

    useEffect(() => model?.setRun(chatId, runScope), [model, chatId, runScope]);

    useEffect(() => model?.resetFolds(), [model]);

    // Whatever asks for a file's card asks for the diffs.
    useEffect(() => {
        if (wanted !== undefined) setFront('main');
    }, [wanted]);

    // A press on a file of the last run plate: its card opens and comes to the top once the list of the run has it.
    useEffect(() => {
        if (!model || wanted === undefined || !listed?.some(file => file.path === wanted)) return;

        model.reveal(wanted);
        model.clearRevealRequest();
        requestAnimationFrame(() => list.current?.scrollToFile(wanted));
    }, [model, wanted, listed]);

    if (!model) return null;

    return (
        <SplitView
            className={styles.root}
            mainMinWidth={CHANGES_READING_MIN_WIDTH}
            sidebarMinWidth={CHANGES_SIDEBAR_MIN_WIDTH}
            resizeLabel={m.desktop_workspace_resize_the_sidebar()}
            toggle={{
                label: m.desktop_workspace_source_control(),
                icon: <Vsc aria-hidden="true" />,
                show: m.desktop_workspace_show_source_control_text(),
                hide: m.desktop_workspace_hide_source_control_text(),
            }}
            end={<ClosePanelButton />}
            sidebarOpen={changesSidebarLayout.open}
            sidebarWidth={changesSidebarLayout.width}
            onSidebarToggle={() => changesSidebarLayout.toggle()}
            onSidebarWidthChange={width => changesSidebarLayout.setWidth(width)}
            front={front}
            onFrontChange={setFront}
            main={actions => (
                <div className={styles.reading} data-changes-reading="">
                    <ChangesToolbar model={model} repository={repository} end={actions} />
                    <ChangesList ref={list} model={model} place={place} />
                </div>
            )}
            sidebar={actions => (
                <ChangesSidebar model={model} place={place} projectId={projectId} chatId={chat?.id} toggle={actions} />
            )}
        />
    );
});
