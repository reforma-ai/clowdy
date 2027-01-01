import type { StreamItemBody } from '@clowdy/protocol';

type AssistantText = Required<Pick<Extract<StreamItemBody, { kind: 'assistant' }>, 'text' | 'presentation'>>;

const OPEN = ':::progress';
const CLOSE = /^:::[ \t]*\r?$/m;

/** Only a whole progress block can be folded. Text beside a block and incomplete blocks stay visible. */
export function assistantPresentation(text: string, done: boolean): AssistantText {
    const start = text.trimStart();
    const opening = /^:::progress[ \t]*\r?\n/.exec(start);

    if (!opening) {
        // A streaming chunk may end partway through the opener.
        return !done && OPEN.startsWith(start.trimEnd())
            ? { text: '', presentation: 'progress' }
            : { text, presentation: 'reply' };
    }

    const content = start.slice(opening[0].length);
    const closing = CLOSE.exec(content);

    if (closing) {
        if (content.slice(closing.index + closing[0].length).trim() === '') {
            return { text: content.slice(0, closing.index).trim(), presentation: 'progress' };
        }
    } else if (!done) {
        return { text: content.replace(/(?:^|\r?\n):{1,2}$/, '').trim(), presentation: 'progress' };
    }

    return { text, presentation: 'reply' };
}
