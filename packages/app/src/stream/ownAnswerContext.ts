import { createContext } from 'react';

import type { ReactNode } from 'react';
import type { OwnAnswer } from './ownAnswer';

/** The field of the person's own words for the question a chat waits on, with the id of that question: only its card draws it. */
export interface QuestionOwnAnswer {
    questionId: string;
    own: OwnAnswer;
    /** Per-sub-question own answer box for multi-question cards. */
    forQuestion?: (subQuestionId: string) => OwnAnswer;
    /** Per-sub-question note box shown in the card's footer tray. */
    noteForQuestion?: (subQuestionId: string) => OwnAnswer;
    note?: OwnAnswer;
    uploading?: boolean;
    cancel?: () => Promise<void>;
    cancelBlocked?: boolean;
    cancelTimeout?: () => void | boolean | Promise<void | boolean>;
    /** Optimistically hides the countdown when the surrounding chat has already cancelled it. */
    timeoutCancelled?: boolean;
}

/** Provided by the chat page (`features/chats/OwnAnswerProvider`), which knows the chat's files, mentions and drafts; without it the question has a plain field. */
export const OwnAnswerContext = createContext<QuestionOwnAnswer | undefined>(undefined);

/** Drafts left in a cancelled question, provided by the chat that owns them. */
export const CancelledAnswerContext = createContext<((questionId: string) => ReactNode) | undefined>(undefined);
