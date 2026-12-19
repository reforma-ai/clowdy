/** What takes files for the answer to a question: dropped on the chat or pasted on the page while the question waits. */
export interface AnswerBoxFiles {
    addFiles: (files: readonly File[]) => void;
    pasteFiles: (files: readonly File[]) => void;
}

/** The answer box of the question each chat waits on, so that the message box, which the zone around the chat knows, hands its files over to it. */
const boxes = new Map<string, AnswerBoxFiles>();

/** Registers the answer box of a chat while its question is shown; the returned function takes it off. */
export function registerAnswerBox(chatId: string, box: AnswerBoxFiles): () => void {
    boxes.set(chatId, box);

    return () => {
        if (boxes.get(chatId) === box) boxes.delete(chatId);
    };
}

export function answerBoxOf(chatId: string | undefined): AnswerBoxFiles | undefined {
    return chatId === undefined ? undefined : boxes.get(chatId);
}
