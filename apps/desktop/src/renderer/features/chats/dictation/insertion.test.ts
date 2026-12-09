import { emptyComposerDoc, mentionNodes } from '@clowdy/components/RichInput';
import { describe, expect, it } from 'vitest';

import { withDictatedText } from './insertion';

import type { ComposerDoc } from '@clowdy/components/RichInput';

const paragraph = (...content: NonNullable<ComposerDoc['content']>): ComposerDoc => ({
    type: 'doc',
    content: [{ type: 'paragraph', content }],
});
const text = (value: string) => ({ type: 'text', text: value });
const lastParagraph = (doc: ComposerDoc) => doc.content![doc.content!.length - 1]!;

describe('withDictatedText', () => {
    it('fills an empty draft without a leading space', () => {
        expect(lastParagraph(withDictatedText(emptyComposerDoc(), 'Hello there')).content).toEqual([
            text('Hello there'),
        ]);
    });

    it('adds a space after a word', () => {
        expect(lastParagraph(withDictatedText(paragraph(text('Fix it')), 'please')).content).toEqual([
            text('Fix it please'),
        ]);
    });

    it('adds no second space after one that is there', () => {
        expect(lastParagraph(withDictatedText(paragraph(text('Fix it ')), 'please')).content).toEqual([
            text('Fix it please'),
        ]);
    });

    it('keeps a chip and its space, and the words before it', () => {
        const doc = paragraph(
            text('Look at '),
            ...mentionNodes({ id: 'a.ts', label: 'a.ts', kind: 'file', trigger: '@' })
        );
        const next = withDictatedText(doc, 'and fix it');
        const content = lastParagraph(next).content!;

        expect(content[0]).toEqual(text('Look at '));
        expect(content[1]!.type).toBe('composerMention');
        expect(content[2]).toEqual(text(' and fix it'));
    });

    it('adds no space after a line break', () => {
        const next = withDictatedText(paragraph(text('One'), { type: 'hardBreak' }), 'two');

        expect(lastParagraph(next).content).toEqual([text('One'), { type: 'hardBreak' }, text('two')]);
    });

    it('starts a new line after a quote at the end, keeping the quote', () => {
        const quote = { type: 'composerQuote', content: [{ type: 'paragraph', content: [text('Quoted')] }] };
        const next = withDictatedText({ type: 'doc', content: [quote] }, 'Reply');

        expect(next.content).toEqual([quote, { type: 'paragraph', content: [text('Reply')] }]);
    });

    it('puts the words on one line and ignores blank text', () => {
        const doc = paragraph(text('A'));

        expect(lastParagraph(withDictatedText(doc, ' b\n c ')).content).toEqual([text('A b c')]);
        expect(withDictatedText(doc, ' \n ')).toBe(doc);
    });

    it('leaves the document it was given as it was', () => {
        const doc = paragraph(text('Keep'));

        withDictatedText(doc, 'this');
        expect(doc).toEqual(paragraph(text('Keep')));
    });
});
