import { GridList, RowActionButton, RowControls } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, AttentionCircle, CommitPull, Diff, FilePlus, Message, Oclock, Upload } from '@clowdy/icons/14';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { branchMergeOptions, openBranchMergeDialog } from '../changes/BranchMergeDialog';
import { baseDisplayName } from '../changes/baseName';
import { changesSummary } from '../changes/changesStage';
import { comparisonCounts } from '../changes/comparisonRelation';
import { filesWords } from '../changes/gitSummary';
import { openRunInChanges, openScopeInChanges } from '../changes/openRunInChanges';
import { openChat } from './archiveChat';
import { ChangesItem as SummaryRow, WorkspaceMenuOwner } from './ChangesItem';
import { ComparisonBaseRow } from './ComparisonBaseRow';
import { plateTotals } from './lastRunRows';
import styles from './SummaryBlocks.module.css';
import { BranchRow, FolderRow } from './SummaryEnvironment';
import { SummaryGroup } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { type SummaryWords, stateNote } from './summaryNotes';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { Chat, GitScope } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { LastRunPlateData } from './LastRunPlate';

const WORDS: SummaryWords = {
    get pending() {
        return m.desktop_conversation_no_changes_until_the_worktree_is_made();
    },
    get reading() {
        return m.desktop_conversation_reading_the_changes();
    },
    unreadable: "Couldn't read the changes",
};

/** The `+12 −3` of a row, as the Changes tab writes them. */
function Counts({ additions, deletions }: { additions: string; deletions: string }) {
    return (
        <span className={styles.counts}>
            {additions && (
                <Text variant="xs" color="success">
                    {additions}
                </Text>
            )}
            {deletions && (
                <Text variant="xs" color="danger">
                    {deletions}
                </Text>
            )}
        </span>
    );
}

/** Pressing a row that only points at the Changes tab: the tab opens, the panel opened if it is shut, as the person left it, and the popover shuts. */
export function useOpenChangesTab(): () => void {
    const root = useRootStore();
    const project = useProjectState();
    const closeSummary = useCloseSummary();

    return () => {
        root.ui.forProject(project.id).openSidePanelTab('changes');
        closeSummary();
    };
}

/**
 * Pressing a row of the Changes group: the Changes tab of the side panel on the scope the row is about, the panel opened if it is shut, and the popover shuts (`scope` is none for a line
 * that has no scope of its own: the tab stays as it was). The tab always shows the place the window works in (`currentPlace`), which is this chat's, so the place a worktree card put in
 * the panel for Files and the terminal (`sidePanelPlace`) is left as the person set it. No git command runs from here: the Sync button of the tab keeps push, pull and update.
 */
export function useOpenChanges(git: SummaryGit): (scope?: GitScope) => void {
    const root = useRootStore();
    const project = useProjectState();
    const openTab = useOpenChangesTab();

    return scope => {
        if (scope === undefined) return openTab();

        openScopeInChanges(root, project.id, git.place, scope);
        openTab();
    };
}

/** The last run's totals open its changes in the side panel. */
function LastRunRow({ chat, lastRun }: { chat: Chat; lastRun: LastRunPlateData }) {
    const root = useRootStore();
    const project = useProjectState();
    const closeSummary = useCloseSummary();
    const { changes, place, scope } = lastRun;
    const totals = plateTotals(changes);

    return (
        <SummaryRow
            icon={<Oclock />}
            detail={
                <>
                    {filesWords(changes.fileCount)} <Counts {...totals} />
                </>
            }
            pressLabel={[`Last run, ${filesWords(changes.fileCount)}`, totals.additions, totals.deletions]
                .filter(Boolean)
                .join(' ')}
            onPress={() => {
                if (openRunInChanges(root, project.id, place, chat.id, scope)) closeSummary();
            }}
        >
            {m.desktop_run_last()}
        </SummaryRow>
    );
}

/** Branch, changes, and pull requests for the chat's place. Rows open the corresponding scope without running git commands. */
export function SummaryChanges({
    chat,
    git,
    lastRun,
    onCommits,
}: {
    chat: Chat | undefined;
    git: SummaryGit;
    lastRun: LastRunPlateData | undefined;
    onCommits: () => void;
}) {
    const state = summaryGitState(git);
    const openChanges = useOpenChanges(git);
    const { facts } = git;
    const transport = usePlaceTransport();
    const root = useRootStore();
    const project = useProjectState();
    const ui = root.ui.forProject(project.id);
    const closeSummary = useCloseSummary();
    const scopeKey = chat?.id ?? 'draft';
    const parent = chat?.parentChatId ? project.chats.get(chat.parentChatId) : undefined;
    const rows: ReactNode[] = [];

    if (state.kind === 'repository' && facts) {
        const summary = changesSummary(state.status, facts.pr);
        const line = summary?.uncommittedLine;
        const { base } = state.status;
        if (!state.status.atDefaultBase)
            rows.push(
                <ComparisonBaseRow
                    key={`comparison-base-${scopeKey}/${facts.key.folderId}/${facts.key.workspaceId ?? ''}`}
                    base={base}
                    facts={facts}
                />
            );
        if (base.state === 'ready' && !state.status.atDefaultBase) {
            const comparison = `${m.desktop_compared_with()} ${baseDisplayName(base.name)}`;
            const divergence = comparisonCounts(base.ahead, base.behind);
            const merge = git.place.workspace && branchMergeOptions(facts, transport);
            rows.push(
                <SummaryRow
                    key="divergence"
                    icon={<Diff aria-hidden="true" />}
                    detail={divergence.content}
                    pressLabel={`${comparison}, ${divergence.text}. ${m.desktop_show_commits()}`}
                    onPress={onCommits}
                    after={
                        merge && (
                            <RowControls>
                                <RowActionButton
                                    icon={<ArrowUpRight aria-hidden="true" />}
                                    label={m.desktop_git_merge_into_branch()}
                                    isDisabled={merge.remote.busy}
                                    onPress={() => {
                                        closeSummary();
                                        openBranchMergeDialog({ ...merge, direction: 'into' });
                                    }}
                                />
                            </RowControls>
                        )
                    }
                >
                    {comparison}
                </SummaryRow>
            );
        }

        if (lastRun && chat) rows.push(<LastRunRow key={`last-run-${lastRun.scope}`} chat={chat} lastRun={lastRun} />);

        if (line)
            rows.push(
                <SummaryRow
                    key="uncommitted"
                    icon={<FilePlus />}
                    pressLabel={`Open Changes, ${line}`}
                    onPress={() => openChanges('uncommitted')}
                >
                    {line}
                </SummaryRow>
            );

        // Keep problems and upstream sync counts alongside the comparison with the base branch.
        if (summary?.stageLine && summary.stage === 'problem')
            rows.push(
                <SummaryRow
                    key="stage"
                    icon={<AttentionCircle />}
                    pressLabel={`Open Changes, ${summary.stageLine}`}
                    onPress={() => openChanges()}
                >
                    {summary.stageLine}
                </SummaryRow>
            );

        if (summary?.syncLine && summary.syncKind !== 'update')
            rows.push(
                <SummaryRow
                    key="sync"
                    icon={summary.syncKind === 'pull' ? <CommitPull /> : <Upload />}
                    pressLabel={`Open Changes, ${summary.syncLine}`}
                    onPress={() => openChanges()}
                >
                    {summary.syncLine}
                </SummaryRow>
            );
    }

    return (
        <SummaryGroup
            title={m.desktop_conversation_workspace()}
            summary={git.place.workspace ? m.desktop_conversation_worktree() : m.desktop_conversation_main_worktree()}
        >
            <div
                onKeyDown={event => {
                    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                    const row = (event.target as Element).closest('[role="row"]');
                    if (!row || !event.currentTarget.contains(row)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = row.getBoundingClientRect();
                    row.dispatchEvent(
                        new MouseEvent('contextmenu', {
                            bubbles: true,
                            cancelable: true,
                            clientX: rect.left,
                            clientY: rect.bottom,
                        })
                    );
                }}
            >
                <WorkspaceMenuOwner>
                    <GridList aria-label={m.desktop_conversation_changes_in_this_chat()} size="sm">
                        {parent && (
                            <SummaryRow
                                icon={<Message aria-hidden="true" />}
                                detail={<span title={parent.title}>{parent.title}</span>}
                                pressLabel={`Open parent chat ${parent.title}`}
                                onPress={() => {
                                    void openChat(root, project, ui, parent.id);
                                    closeSummary();
                                }}
                            >
                                {m.desktop_workspace_parent()}
                            </SummaryRow>
                        )}
                        <FolderRow
                            key={`folder-${scopeKey}/${git.place.folder.id}/${git.place.workspace?.id ?? ''}`}
                            git={git}
                            pending={state.kind === 'pending'}
                        />
                        {state.kind === 'repository' && (
                            <BranchRow
                                key={`${scopeKey}/${git.place.folder.id}/${git.place.workspace?.id ?? ''}`}
                                git={git}
                                status={state.status}
                            />
                        )}
                        {lastRun && chat && !(state.kind === 'repository' && facts) && (
                            <LastRunRow key={`last-run-${lastRun.scope}`} chat={chat} lastRun={lastRun} />
                        )}
                        {rows.length > 0 ? rows : state.kind !== 'repository' && stateNote(git, WORDS)}
                    </GridList>
                </WorkspaceMenuOwner>
            </div>
        </SummaryGroup>
    );
}
