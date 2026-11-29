import { Collapsible, CollapsibleMotionContent } from '@clowdy/components/Collapsible';
import { Menu, MenuItem } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { AttentionCircle, Commit, Copy, FileArrow, Folder, Oclock, Upload } from '@clowdy/icons/14';
import { useState } from 'react';

import { useProjectState, useRootStore } from '../../stores';
import { changesSummary } from '../changes/changesStage';
import {
    additionsWords,
    CHANGE_KIND_VIEW,
    deletionsWords,
    filesWords,
    hasBranchFiles,
    splitPath,
} from '../changes/gitSummary';
import { baseStateWords, LIST_TEXT } from '../changes/listState';
import { openRunInChanges, openScopeInChanges } from '../changes/openRunInChanges';
import { absolutePath, openActions, openEffects } from '../openWith';
import { placePath } from '../sidePanel/currentPlace';
import { plateTotals, rowCounts, rowLabel } from './lastRunRows';
import { SummaryPullRequests } from './SummaryBlocks';
import styles from './SummaryBlocks.module.css';
import { BranchRow } from './SummaryEnvironment';
import { SummaryGroup, SummaryNote, SummaryRow } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { type SummaryWords, stateNote } from './summaryNotes';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { Chat, GitChangedFile, GitScope } from '@clowdy/protocol';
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

/** The menu of a changed file: the copies of its path, the same items and the same toast as `Copy path` everywhere. */
function FileMenu({ file, git, done }: { file: GitChangedFile; git: SummaryGit; done: () => void }) {
    const actions = openActions({
        target: { path: absolutePath(placePath(git.place), file.path), relative: file.path, kind: 'file' },
        programs: {},
        effects: openEffects,
    }).filter(action => action.group === 'copy');

    return (
        <PopoverScroll>
            <Menu
                aria-label={`Actions for ${file.path}`}
                size="sm"
                onAction={key => {
                    done();
                    actions.find(action => action.id === key)?.run();
                }}
            >
                {actions.map(action => (
                    <MenuItem
                        key={action.id}
                        id={action.id}
                        icon={<Copy aria-hidden="true" />}
                        textValue={action.label}
                    >
                        {action.label}
                    </MenuItem>
                ))}
            </Menu>
        </PopoverScroll>
    );
}

/** One file of the last run: the letter of what happened to it, its path as the Changes tab's cards write it, and its lines. A press opens the Changes tab on the run with the file's card up. */
function RunFileRow({ file, git, onOpen }: { file: GitChangedFile; git: SummaryGit; onOpen: (path: string) => void }) {
    const kind = CHANGE_KIND_VIEW[file.kind];
    const counts = rowCounts(file);
    const { folder, name } = splitPath(file.path);

    return (
        <SummaryRow
            icon={
                <Text variant="xs" weight="medium" color={kind.color} className={styles.glyph}>
                    {kind.glyph}
                </Text>
            }
            detail={counts && <Counts {...counts} />}
            pressLabel={rowLabel(file)}
            onPress={() => onOpen(file.path)}
            menu={{
                label: `More for ${file.path}`,
                render: ({ done }) => <FileMenu file={file} git={git} done={done} />,
            }}
        >
            <span className={styles.filePath} dir="rtl" title={file.path}>
                <bdi dir="ltr">
                    {folder && <span className={styles.fileFolder}>{folder}</span>}
                    {name}
                </bdi>
            </span>
        </SummaryRow>
    );
}

/** What the chat's last run changed: a row of its numbers that unfolds to the files, which are rows of their own. The row is not there while the run works or when it changed nothing. */
function LastRunRows({ chat, git, lastRun }: { chat: Chat; git: SummaryGit; lastRun: LastRunPlateData }) {
    const root = useRootStore();
    const project = useProjectState();
    const closeSummary = useCloseSummary();
    const [expanded, setExpanded] = useState(false);
    const { changes, place, scope } = lastRun;
    const totals = plateTotals(changes);

    return (
        <Collapsible as="Fragment" open={expanded} onOpenChange={setExpanded}>
            <SummaryRow
                icon={<Oclock />}
                detail={
                    <>
                        {filesWords(changes.fileCount)} <Counts {...totals} />
                    </>
                }
                expanded={expanded}
                pressLabel={`Last run, ${filesWords(changes.fileCount)}, ${totals.additions} ${totals.deletions}`}
                onPress={() => setExpanded(open => !open)}
            >
                Last run
            </SummaryRow>
            <CollapsibleMotionContent>
                <div className={styles.fileList} role="group" aria-label="Files the run changed">
                    {changes.files.map(file => (
                        <RunFileRow
                            key={file.path}
                            file={file}
                            git={git}
                            onOpen={path => {
                                openRunInChanges(root, project.id, place, chat.id, scope, path);
                                closeSummary();
                            }}
                        />
                    ))}
                </div>
            </CollapsibleMotionContent>
        </Collapsible>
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
                    icon={<FileArrow />}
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
        <SummaryGroup
            title="Changes"
            summary={
                state.kind === 'repository' && facts?.branch?.baseState === 'ready' && hasBranchFiles(facts.branch) ? (
                    <Counts additions={additionsWords(facts.branch)} deletions={deletionsWords(facts.branch)} />
                ) : undefined
            }
        >
            {state.kind === 'repository' && <BranchRow git={git} status={state.status} />}
            {lastRun && <LastRunRows key={lastRun.scope} chat={chat} git={git} lastRun={lastRun} />}
            {rows.length > 0 ? rows : state.kind !== 'repository' && stateNote(git, WORDS)}
            <SummaryPullRequests git={git} />
        </SummaryGroup>
    );
}
