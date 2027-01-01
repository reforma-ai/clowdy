import type { ReactNode } from 'react';

/** What the panel gives the field of the person's own words, to tell it what the panel does with it. */
export interface OwnAnswerControls {
    /** The person chose their own answer. */
    selected: boolean;
    /** Hint shown in an empty field. */
    placeholder?: string;
    /** Accessible name when the field belongs to the whole card. */
    label?: string;
    /** The round's note has room for a few lines; a per-question note is compact and puts its attachment action in the bottom corner. */
    variant?: 'note' | 'subnote';
    /** Focus a field opened by an explicit edit action. */
    autoFocus?: boolean;
    /** The caret went into the field: its row is the one picked. */
    onFocus: () => void;
    /** The person asked to send what is in the field (Enter). */
    onSubmit: () => void;
}

/**
 * The answer in the person's own words, when it is more than plain text: a message box with words, mentions and files. The box under the chat provides it
 * (`features/chats/useOwnAnswer`), since the stream knows nothing of the message box; without one the panel has a plain field of its own.
 */
export interface OwnAnswer {
    /** The field, drawn in the row of the person's own words. */
    render: (controls: OwnAnswerControls) => ReactNode;
    /** There is nothing to send: no words and no files. */
    empty: boolean;
    /** Files are still uploading. */
    uploading?: boolean;
    /** Why what is there cannot be sent yet (a file still going up, or one that did not), which is also the reason the send button is off. */
    blocked?: string;
    /** Puts the caret in the field. */
    focus: () => void;
    /** What the row sends, as `run.answer` takes it: the words (Markdown) and the ids of the files uploaded. `undefined` when nothing can be sent. */
    take: () => { answer: string; attachmentIds?: string[] } | undefined;
    /** Discards the results of a file paste that started before submit or cancel. */
    invalidatePaste?: () => void;
    /** The answer went through: the words and the files of the field are no more. */
    clear: () => void;
}
