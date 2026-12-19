import * as m from '@clowdy/i18n/messages';

import { ChangesNote as SummaryNote } from './ChangesItem';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { ReactNode } from 'react';

/** What a block says while the place cannot tell it yet, with the words each block has for it. */
export interface SummaryWords {
    /** The worktree is not made yet (the chat's first turn makes it). */
    pending: string;
    reading: string;
    unreadable: string;
}

/** The note a block shows for a place that is not ready to be read, a read that has not ended, a read that failed with no kept answer, or a place that is no repository. */
export function stateNote(git: SummaryGit, words: SummaryWords): ReactNode {
    const state = summaryGitState(git);

    if (state.kind === 'pending') return <SummaryNote>{words.pending}</SummaryNote>;

    if (state.kind === 'reading') return <SummaryNote>{words.reading}</SummaryNote>;

    if (state.kind === 'unreadable') return <SummaryNote>{words.unreadable}</SummaryNote>;

    if (state.kind === 'none') return <SummaryNote>{m.desktop_conversation_not_a_git_repository()}</SummaryNote>;

    return null;
}
