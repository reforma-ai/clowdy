import { GridList } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { AttentionCircle, Commit, Folder, Oclock, Upload } from '@clowdy/icons/14';

import { useProjectState, useRootStore } from '../../stores';
import { changesSummary } from '../changes/changesStage';
import { additionsWords, deletionsWords, filesWords, hasBranchFiles } from '../changes/gitSummary';
import { baseStateWords, LIST_TEXT } from '../changes/listState';
import { openRunInChanges, openScopeInChanges } from '../changes/openRunInChanges';
import { ChangesNote as SummaryNote, ChangesItem as SummaryRow } from './ChangesItem';
import { plateTotals } from './lastRunRows';
import { SummaryPullRequests } from './SummaryBlocks';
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
    pending: 'No changes until the worktree is made',
    reading: 'Reading the changes',
    unreadable: "Couldn't read the changes",
};

/** The `+12 −3` of a row, as the Changes tab writes them. */
function Counts({ additions, deletions }: { additions: string; deletions: string }) {
    return (
        <span className={styles.counts}>
            <Text variant="xs" color="success">
                {additions}
            </Text>
            <Text variant="xs" color="danger">
                {deletions}
            </Text>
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
            pressLabel={`Last run, ${filesWords(changes.fileCount)}, ${totals.additions} ${totals.deletions}`}
            onPress={() => {
                if (openRunInChanges(root, project.id, place, chat.id, scope)) closeSummary();
            }}
        >
            Last run
        </SummaryRow>
    );
}

/** Branch, changes, and pull requests for the chat's place. Rows open the corresponding scope without running git commands. */
export function SummaryChanges({
    chat,
    git,
    lastRun,
}: {
    chat: Chat;
    git: SummaryGit;
    lastRun: LastRunPlateData | undefined;
}) {
    const state = summaryGitState(git);
    const openChanges = useOpenChanges(git);
    const { facts } = git;
    const rows: ReactNode[] = [];

    if (state.kind === 'repository' && facts) {
        const summary = changesSummary(state.status, facts.pr);
        const line = summary?.uncommittedLine;
        const { branch } = facts;

        if (line)
            rows.push(
                <SummaryRow
                    key="uncommitted"
                    icon={<Folder />}
                    pressLabel={`Open Changes, ${line}`}
                    onPress={() => openChanges('uncommitted')}
                >
                    {line}
                </SummaryRow>
            );

        if (branch?.baseState === 'ready') {
            const ahead = state.status.base.state === 'ready' ? state.status.base.ahead : undefined;
            const committed =
                hasBranchFiles(branch) || (ahead !== undefined && ahead > 0)
                    ? `${filesWords(branch.files)} on the branch${ahead !== undefined ? ` (${ahead} ${ahead === 1 ? 'commit' : 'commits'})` : ''}`
                    : null;

            rows.push(
                <SummaryRow
                    key="branch"
                    icon={<Commit />}
                    pressLabel={`Open Changes, ${committed ?? LIST_TEXT.nothingOnBranch}`}
                    onPress={() => openChanges('branch')}
                >
                    {committed ?? LIST_TEXT.nothingOnBranch}
                </SummaryRow>
            );
        } else if (!branch && facts.changes.error && facts.changes.value === undefined) {
            rows.push(<SummaryNote key="branch-error">{WORDS.unreadable}</SummaryNote>);
        } else if (branch) {
            rows.push(
                <SummaryRow key="base" icon={<Commit />}>
                    <span className={styles.note}>
                        {baseStateWords(branch.baseState) ?? 'There is no base branch to compare with yet'}
                    </span>
                </SummaryRow>
            );
        }

        // The lines of the rail's tooltip about commits: the stage's own while it is about commits or a stopped merge, and the sync button's.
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

        if (summary?.syncLine)
            rows.push(
                <SummaryRow
                    key="sync"
                    icon={<Upload />}
                    pressLabel={`Open Changes, ${summary.syncLine}`}
                    onPress={() => openChanges()}
                >
                    {summary.syncLine}
                </SummaryRow>
            );
    }

    return (
        <SummaryGroup title="Workspace">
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
                <GridList aria-label="Changes in this chat" size="sm">
                    <FolderRow git={git} pending={state.kind === 'pending'} />
                    {state.kind === 'repository' && <BranchRow git={git} status={state.status} />}
                    {lastRun && <LastRunRow key={lastRun.scope} chat={chat} lastRun={lastRun} />}
                    {state.kind === 'repository' &&
                        facts?.branch?.baseState === 'ready' &&
                        hasBranchFiles(facts.branch) && (
                            <SummaryRow
                                icon={<Commit />}
                                detail={
                                    <Counts
                                        additions={additionsWords(facts.branch)}
                                        deletions={deletionsWords(facts.branch)}
                                    />
                                }
                                pressLabel={`Open Changes, branch totals ${additionsWords(facts.branch)} ${deletionsWords(facts.branch)}`}
                                onPress={() => openChanges('branch')}
                            >
                                Changes
                            </SummaryRow>
                        )}
                    {rows.length > 0 ? rows : state.kind !== 'repository' && stateNote(git, WORDS)}
                    <SummaryPullRequests git={git} />
                </GridList>
            </div>
        </SummaryGroup>
    );
}
