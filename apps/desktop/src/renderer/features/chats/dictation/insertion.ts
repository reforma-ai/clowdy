import { appendTextToDoc, type ComposerDoc } from '@clowdy/components/RichInput';

/**
 * The draft with dictated text at its end: everything in it stays (words, chips, quotes), and a space separates the new words only when the draft
 * ends in a word of its own. A quote at the end gets a new line after it, as typing there would.
 */
export function withDictatedText(doc: ComposerDoc, text: string): ComposerDoc {
    const words = text.replace(/\s+/g, ' ').trim();

    if (!words) return doc;

    const blocks = doc.content ?? [];
    const last = blocks[blocks.length - 1];
    let separator = '';

    if (last?.type === 'paragraph') {
        const inline = last.content ?? [];
        const end = inline[inline.length - 1];

        if (end?.type === 'text') separator = /\s$/.test(end.text ?? '') ? '' : ' ';
        else if (end && end.type !== 'hardBreak') separator = ' ';
    }

    return appendTextToDoc(doc, `${separator}${words}`);
}
