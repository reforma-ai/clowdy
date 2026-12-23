import { folderNames } from '@clowdy/protocol';
import { useEffect, useRef } from 'react';

import { useProjectState, useProjectUi } from '../../stores';
import { chatFolder } from '../agents/agentTree';
import { pullRequestRows } from '../changes/BranchPullRequestList';
import { useBranchPullRequests } from '../changes/branchPullRequests';
import { mergeChatPullRequestRows, useChatPullRequests } from '../changes/chatPullRequests';
import { useGitFacts } from '../changes/useGitFacts';
import { chatPlace, currentPlace, isPlaceReady, type Place } from '../sidePanel/currentPlace';

import type { Chat, GitStatus } from '@clowdy/protocol';
import type { BranchPullRequestFact } from '../changes/branchPullRequests';
import type { PlaceFacts } from '../changes/gitFacts';

/** A pull request as the Changes tab's list draws it: the summary, its checks when it is the current one, and whether the answer is a kept one. */
export type SummaryPullRequest = ReturnType<typeof pullRequestRows>[number];

/** What the summary popover's git blocks read of the chat's place. */
export interface SummaryGit {
    place: Place;
    /** The name of the folder the chat works in, as the chat list calls it. */
    folderName: string;
    /** The place's facts: nothing for a worktree that is not made yet (`isPlaceReady`). */
    facts: PlaceFacts | undefined;
    /** The branch the place has checked out, when it is on one. */
    branch: string | undefined;
    /** The branch's active and recent pull requests, including archived rows. */
    pullRequests: SummaryPullRequest[];
    /** The current request or a live request from branch history, excluding chat links. */
    hasBranchPullRequest: boolean;
    /** The branch's pull request history has not answered yet and has no kept answer. */
    pullRequestsReading: boolean;
    /** No history could be read and there is no kept answer. */
    pullRequestsError: boolean;
}

/**
 * The git facts of the place a chat works in and the pull requests of its branch, read for as long as the caller is drawn. The Info panel is its only caller, so nothing
 * is read while the panel is shut: the facts' store counts its observers, keeps the last answer of a place that nobody observes any more, and a reopened panel draws that answer
 * at once while the new reads are on their way.
 */
export function useSummaryGit(chat: Chat | undefined, enabled: boolean): SummaryGit | undefined {
    const project = useProjectState();
    const ui = useProjectUi();
    const { folders } = project.project;
    const found = enabled && chat ? chatFolder(project.chats, folders, chat.id) : undefined;
    const place = !enabled ? undefined : chat ? chatPlace(folders, chat, found?.folder) : currentPlace(project, ui);
    const facts = useGitFacts(project.id, place);
    const status = facts?.status.value;
    const branch = status?.isRepository === true && status.head.kind === 'branch' ? status.head.name : undefined;
    const history: BranchPullRequestFact | undefined = useBranchPullRequests(
        branch && place ? { projectId: project.id, folderId: place.folder.id, branch } : undefined
    );
    const current = branch !== undefined && facts?.pr?.head === branch ? facts.pr : undefined;
    const repo = facts?.repo;
    const currentStale = facts?.pullRequest.stale ?? false;

    // The open PR can be discovered before the separately cached history catches up.
    useEffect(() => {
        if (history && repo && current && !currentStale) history.noteCurrent(repo, current);
    }, [history, repo, current, currentStale]);

    // A round of the facts (the window's focus, the end of a run, a commit) reads the history again, as the Changes sidebar does.
    const generation = facts?.generation;
    const prior = useRef({ history, generation });

    useEffect(() => {
        const before = prior.current;

        prior.current = { history, generation };

        if (history && before.history === history && before.generation !== generation) void history.refresh(true);
    }, [history, generation]);

    const branchRows = pullRequestRows(history?.pullRequests ?? [], history?.stale ?? false, current, currentStale);
    const { items: linkedPullRequests } = useChatPullRequests({
        projectId: project.id,
        chatId: enabled ? chat?.id : undefined,
        refreshKey: facts?.generation,
    });
    if (!place) return undefined;
    const folderIndex = folders.indexOf(place.folder);
    const folderName =
        found?.name ?? (folderIndex >= 0 ? folderNames(folders)[folderIndex] : undefined) ?? place.folder.path;
    const rows = mergeChatPullRequestRows(branchRows, linkedPullRequests);

    return {
        place,
        folderName,
        facts,
        branch,
        pullRequests: rows,
        hasBranchPullRequest: !!current || branchRows.some(row => row.state === 'open' || row.state === 'draft'),
        pullRequestsReading: history !== undefined && history.value === undefined && history.error === undefined,
        pullRequestsError: history !== undefined && history.value === undefined && history.error !== undefined,
    };
}

/**
 * What the git blocks can say of the place before they say anything of its git: its worktree is not made yet (the chat's first turn makes it), the first read has not ended, it has
 * ended with nothing (the daemon could not read the place and there is no kept answer), the place is no repository, or it is one and the status is here. A read that failed after a good
 * one is still a `repository` or `none`: the facts keep the last good answer.
 */
export type SummaryGitState =
    | { kind: 'pending' }
    | { kind: 'reading' }
    | { kind: 'unreadable' }
    | { kind: 'none' }
    | { kind: 'repository'; status: Extract<GitStatus, { isRepository: true }> };

export function summaryGitState({ place, facts }: Pick<SummaryGit, 'place' | 'facts'>): SummaryGitState {
    if (!isPlaceReady(place)) return { kind: 'pending' };

    const status = facts?.status.value;

    if (status === undefined) return facts?.status.settled ? { kind: 'unreadable' } : { kind: 'reading' };

    return status.isRepository ? { kind: 'repository', status } : { kind: 'none' };
}
