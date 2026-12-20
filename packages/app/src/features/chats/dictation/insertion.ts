import { appendTextToDoc, type ComposerDoc } from '@clowdy/components/RichInput';

/**
 * The draft with dictated text at its end, on a line of its own: everything in it stays (words, chips, quotes). A draft whose last line has something
 * on it gets a line break first; an empty draft, and one that ends in a line break or an empty line, takes the words where it ends, so no blank line
 * comes between. A quote or another block at the end gets a new line after it, as typing there would.
 */
export function withDictatedText(doc: ComposerDoc, text: string): ComposerDoc {
    const words = text.replace(/\s+/g, ' ').trim();

    if (!words) return doc;

    const blocks = doc.content ?? [];
    const last = blocks[blocks.length - 1];
    const end = last?.type === 'paragraph' ? last.content?.[last.content.length - 1] : undefined;

    if (!end || end.type === 'hardBreak') return appendTextToDoc(doc, words);

    const next = structuredClone(doc);
    const paragraph = next.content![next.content!.length - 1]!;

    paragraph.content = [...paragraph.content!, { type: 'hardBreak' }];

    return appendTextToDoc(next, words);
}
