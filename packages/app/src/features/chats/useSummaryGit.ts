import { folderNames } from '@clowdy/protocol';

import { useProjectState, useProjectUi } from '../../stores';
import { chatFolder } from '../agents/agentTree';
import { useGitFacts } from '../changes/useGitFacts';
import { chatPlace, currentPlace, isPlaceReady, type Place } from '../sidePanel/currentPlace';

import type { Chat, GitStatus } from '@clowdy/protocol';
import type { PlaceFacts } from '../changes/gitFacts';

/** What the summary popover's git blocks read of the chat's place. */
export interface SummaryGit {
    place: Place;
    /** The name of the folder the chat works in, as the chat list calls it. */
    folderName: string;
    /** The place's facts: nothing for a worktree that is not made yet (`isPlaceReady`). */
    facts: PlaceFacts | undefined;
    /** The branch the place has checked out, when it is on one. */
    branch: string | undefined;
}

/**
 * The git facts of the place a chat works in and its checked-out branch, read for as long as the caller is drawn. The Info panel is its only caller, so nothing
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
    if (!place) return undefined;
    const folderIndex = folders.indexOf(place.folder);
    const folderName =
        found?.name ?? (folderIndex >= 0 ? folderNames(folders)[folderIndex] : undefined) ?? place.folder.path;

    return {
        place,
        folderName,
        facts,
        branch,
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
