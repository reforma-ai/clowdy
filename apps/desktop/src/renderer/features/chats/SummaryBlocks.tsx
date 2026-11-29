import { Chip } from '@clowdy/components/Chip';
import { GridList } from '@clowdy/components/List';
import { PathText } from '@clowdy/components/PathText';
import { Meter } from '@clowdy/components/ProgressBar';
import { Text } from '@clowdy/components/Text';
import { Commit, Folder, Version, WorktreeFolder } from '@clowdy/icons/14';

import { tildePath } from '../../shared/displayPath';
import { homeFolder } from '../../shared/homeFolder';
import { useAgentModels, useProjectState, useRootStore } from '../../stores';
import { changesSummary } from '../changes/changesStage';
import {
    accessHint,
    accessHintTitle,
    additionsWords,
    aheadBehindWords,
    deletionsWords,
    filesWords,
    hasBranchFiles,
} from '../changes/gitSummary';
import { PullRequestChip } from '../changes/PullRequestChip';
import { placePath } from '../sidePanel/currentPlace';
import { ComposerBanner, ComposerBannerStatus, useCloseSummary } from './ComposerBanner';
import { contextFill } from './contextUsage';
import { modelRow } from './modelSelection';
import styles from './SummaryBlocks.module.css';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { Chat, Run } from '@clowdy/protocol';
import type { ReactNode } from 'react';

/** What a block says while the place cannot tell it yet, with the words each block has for it. */
interface Words {
    /** The worktree is not made yet (the chat's first turn makes it). */
    pending: string;
    reading: string;
    unreadable: string;
}

const NOT_A_REPOSITORY = 'Not a git repository';

/** The title of a block, with a muted word at its end (the space's name, the model). */
function BlockTitle({ children, summary }: { children: ReactNode; summary?: string }) {
    return (
        <div className={styles.title}>
            <Text variant="xs" weight="medium" className={styles.titleText}>
                {children}
            </Text>
            {summary && (
                <Text variant="xs" color="secondary" className={styles.titleSummary} title={summary}>
                    {summary}
                </Text>
            )}
        </div>
    );
}

/** A row that only says something, muted, such as why a block has nothing to list. */
function Note({ children, icon, title }: { children: ReactNode; icon?: ReactNode; title?: string }) {
    return (
        <ComposerBannerStatus icon={icon}>
            <span className={styles.note} title={title}>
                {children}
            </span>
        </ComposerBannerStatus>
    );
}

/** The note a block shows for a place that is not ready to be read, a read that has not ended, a read that failed with no kept answer, or a place that is no repository. */
function stateNote(git: SummaryGit, words: Words): ReactNode {
    const state = summaryGitState(git);

    if (state.kind === 'pending') return <Note>{words.pending}</Note>;

    if (state.kind === 'reading') return <Note>{words.reading}</Note>;

    if (state.kind === 'unreadable') return <Note>{words.unreadable}</Note>;

    if (state.kind === 'none') return <Note>{NOT_A_REPOSITORY}</Note>;

    return null;
}

/**
 * Where the chat works: the folder with its path (home as `~`), the branch with a Worktree badge when the chat works in a worktree of the folder, and how far the branch is from its
 * base, in the words of the Changes tab. The space's name is at the end of the title.
 */
export function SummaryEnvironment({ git }: { git: SummaryGit }) {
    const project = useProjectState();
    const { place } = git;
    const state = summaryGitState(git);
    // A worktree that is not made yet has no path to show: the folder is what the chat stands in until its first turn.
    const path = state.kind === 'pending' ? place.folder.path : placePath(place);
    const words: Words = {
        pending: 'Worktree not made yet',
        reading: 'Reading the branch',
        unreadable: "Couldn't read the branch",
    };
    let branch: ReactNode;

    if (state.kind === 'pending') {
        branch = (
            <ComposerBannerStatus icon={<WorktreeFolder />} detail={place.workspace?.branch}>
                {words.pending}
            </ComposerBannerStatus>
        );
    } else if (state.kind === 'repository') {
        const { head } = state.status;
        const name =
            head.kind === 'branch'
                ? head.name
                : head.kind === 'detached'
                  ? `Detached at ${head.commit.slice(0, 7)}`
                  : `${head.name}, no commits yet`;

        branch = (
            <ComposerBannerStatus
                icon={<Version />}
                detail={
                    place.workspace && (
                        <Chip size="xs" icon={<WorktreeFolder />}>
                            Worktree
                        </Chip>
                    )
                }
            >
                <span title={name}>{name}</span>
            </ComposerBannerStatus>
        );
    } else {
        branch = stateNote(git, words);
    }

    const base = state.kind === 'repository' ? aheadBehindWords(git.facts?.base) : undefined;

    return (
        <ComposerBanner role="group" aria-label="Environment">
            <BlockTitle summary={project.project.name}>Environment</BlockTitle>
            <ComposerBannerStatus icon={place.workspace && state.kind !== 'pending' ? <WorktreeFolder /> : <Folder />}>
                <span className={styles.where}>
                    <span className={styles.folder} title={git.folderName}>
                        {git.folderName}
                    </span>
                    <PathText className={styles.path} path={tildePath(path, homeFolder.path)} emphasizeName={false} />
                </span>
            </ComposerBannerStatus>
            {branch}
            {base && <ComposerBannerStatus icon={<Commit />}>{base}</ComposerBannerStatus>}
        </ComposerBanner>
    );
}

/**
 * How full the model's window is: the percent and the size at the end of a line and a small bar under it, the same numbers the ring in the message box shows (`contextFill`), with
 * the chat's model at the end of the title. A chat whose orchestrator has not reported its window says so.
 */
export function SummaryContext({ chat, run }: { chat: Chat; run: Run | undefined }) {
    const engine = chat.engine ?? run?.engine;
    const modelId = chat.model ?? run?.model;
    const list = useAgentModels(engine);
    const models = list?.models?.state === 'ok' ? list.models.models : [];
    const model = modelId ? (modelRow(models, modelId)?.name ?? modelId) : undefined;
    const fill = run?.context ? contextFill(run.context) : undefined;

    return (
        <ComposerBanner role="group" aria-label="Context">
            <BlockTitle summary={model}>Context</BlockTitle>
            {fill ? (
                <div className={styles.context}>
                    <div className={styles.readout}>
                        <Text variant="xs">{fill.label}</Text>
                        <Text variant="xs" color="secondary">{`${fill.used} / ${fill.size}`}</Text>
                    </div>
                    <Meter
                        className={styles.meter}
                        aria-label="Context used"
                        value={fill.percent}
                        valueLabel={fill.label}
                        tone={fill.tone === 'normal' ? 'primary' : fill.tone}
                    />
                </div>
            ) : (
                <Note>No reading yet</Note>
            )}
        </ComposerBanner>
    );
}

/**
 * What the chat's place has changed: the files not committed and what is committed on the branch against its base, the counts of the Changes tab. A press on either opens the Changes
 * tab (`onOpen`), which the popover follows by shutting.
 */
export function SummaryChanges({ git, onOpen }: { git: SummaryGit; onOpen: () => void }) {
    const state = summaryGitState(git);
    const words: Words = {
        pending: 'No changes until the worktree is made',
        reading: 'Reading the changes',
        unreadable: "Couldn't read the changes",
    };
    const { facts } = git;
    const rows: ReactNode[] = [];

    if (state.kind === 'repository' && facts) {
        // The rail's own line, so a tree too big to list reads `1000+ uncommitted files` here as there.
        const line = changesSummary(state.status, undefined)?.uncommittedLine ?? 'Everything is committed';
        const { branch } = facts;

        rows.push(
            <ComposerBannerStatus
                key="uncommitted"
                icon={<Folder />}
                onPress={onOpen}
                pressLabel={`Open Changes, ${line}`}
            >
                {line}
            </ComposerBannerStatus>
        );

        if (branch?.baseState === 'ready') {
            const committed = hasBranchFiles(branch) ? `${filesWords(branch.files)} on the branch` : null;

            rows.push(
                <ComposerBannerStatus
                    key="branch"
                    icon={<Commit />}
                    onPress={onOpen}
                    pressLabel={`Open Changes, ${committed ?? 'nothing is committed on the branch yet'}`}
                    detail={
                        hasBranchFiles(branch) && (
                            <span className={styles.counts}>
                                <Text variant="xs" color="success">
                                    {additionsWords(branch)}
                                </Text>
                                <Text variant="xs" color="danger">
                                    {deletionsWords(branch)}
                                </Text>
                            </span>
                        )
                    }
                >
                    {committed ?? 'Nothing is committed on the branch yet'}
                </ComposerBannerStatus>
            );
        } else if (branch) {
            rows.push(
                <Note key="base" icon={<Commit />}>
                    There is no base branch to compare with yet
                </Note>
            );
        }
    }

    return (
        <ComposerBanner role="group" aria-label="Changes">
            <BlockTitle>Changes</BlockTitle>
            {rows.length > 0 ? rows : stateNote(git, words)}
        </ComposerBanner>
    );
}

/**
 * The pull requests of the chat's branch, the Changes tab's rows (`PullRequestChip`): the open and draft ones, else the newest merged one. A press opens one on GitHub and shuts the
 * popover. Without one, the block says why in words: no repository, the worktree is not made, `gh` is missing or signed out (as the tab says it), nothing could be read, or there is none.
 */
export function SummaryPullRequests({ git }: { git: SummaryGit }) {
    const closeSummary = useCloseSummary();
    const state = summaryGitState(git);
    const { facts, pullRequests } = git;
    const words: Words = {
        pending: 'No pull request until the worktree is made',
        reading: 'Reading pull requests',
        unreadable: "Couldn't read pull requests",
    };
    let content: ReactNode;

    if (pullRequests.length > 0) {
        content = (
            <GridList size="sm" aria-label="Pull requests" className={styles.pullRequests} onAction={closeSummary}>
                {pullRequests.map(pr => (
                    <PullRequestChip key={pr.url} pr={pr} stale={pr.stale} />
                ))}
            </GridList>
        );
    } else if (state.kind !== 'repository' || !facts) {
        content = stateNote(git, words);
    } else {
        const hint = accessHint(facts.access, facts.repo);
        const { pullRequest } = facts;

        content = hint ? (
            <Note title={accessHintTitle(facts.access, facts.repo)}>{hint}</Note>
        ) : !pullRequest.settled || git.pullRequestsReading ? (
            <Note>{words.reading}</Note>
        ) : pullRequest.error !== undefined && pullRequest.value === undefined ? (
            <Note>{words.unreadable}</Note>
        ) : (
            <Note>{git.branch ? 'No pull request' : 'No pull request while no branch is checked out'}</Note>
        );
    }

    return (
        <ComposerBanner role="group" aria-label="Pull requests of the branch">
            <BlockTitle>Pull requests</BlockTitle>
            {content}
        </ComposerBanner>
    );
}

/**
 * Pressing Changes in the summary: the Changes tab of the side panel, the panel opened if it is shut. The tab always shows the place the window works in (`currentPlace`), which is
 * this chat's, so the place a worktree card put in the panel for Files and the terminal (`sidePanelPlace`) is left as the person set it.
 */
export function useOpenChanges(): () => void {
    const root = useRootStore();
    const project = useProjectState();
    const closeSummary = useCloseSummary();

    return () => {
        root.ui.forProject(project.id).openSidePanelTab('changes');
        closeSummary();
    };
}
