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

    it('starts a new line after a word, keeping a space typed at the end', () => {
        expect(lastParagraph(withDictatedText(paragraph(text('Fix it')), 'please')).content).toEqual([
            text('Fix it'),
            { type: 'hardBreak' },
            text('please'),
        ]);
        expect(lastParagraph(withDictatedText(paragraph(text('Fix it ')), 'please')).content).toEqual([
            text('Fix it '),
            { type: 'hardBreak' },
            text('please'),
        ]);
    });

    it('keeps a chip at the end, and the words before it, and starts a new line after it', () => {
        const doc = paragraph(
            text('Look at '),
            ...mentionNodes({ id: 'a.ts', label: 'a.ts', kind: 'file', trigger: '@' })
        );
        const content = lastParagraph(withDictatedText(doc, 'and fix it')).content!;
        const chip = doc.content![0]!.content!.slice(1);

        expect(content).toEqual([text('Look at '), ...chip, { type: 'hardBreak' }, text('and fix it')]);
        expect(content.some(node => node.type === 'composerMention')).toBe(true);
    });

    it('adds no blank line after a line break at the end', () => {
        const next = withDictatedText(paragraph(text('One'), { type: 'hardBreak' }), 'two');

        expect(lastParagraph(next).content).toEqual([text('One'), { type: 'hardBreak' }, text('two')]);
    });

    it('adds no blank line after an empty line at the end', () => {
        const doc: ComposerDoc = {
            type: 'doc',
            content: [{ type: 'paragraph', content: [text('One')] }, { type: 'paragraph' }],
        };

        expect(withDictatedText(doc, 'two').content).toEqual([
            { type: 'paragraph', content: [text('One')] },
            { type: 'paragraph', content: [text('two')] },
        ]);
    });

    it('starts a new line after a quote at the end, keeping the quote', () => {
        const quote = { type: 'composerQuote', content: [{ type: 'paragraph', content: [text('Quoted')] }] };
        const next = withDictatedText({ type: 'doc', content: [quote] }, 'Reply');

        expect(next.content).toEqual([quote, { type: 'paragraph', content: [text('Reply')] }]);
    });

    it('puts the words on one line and ignores blank text', () => {
        const doc = paragraph(text('A'));

        expect(lastParagraph(withDictatedText(doc, ' b\n c ')).content).toEqual([
            text('A'),
            { type: 'hardBreak' },
            text('b c'),
        ]);
        expect(withDictatedText(doc, ' \n ')).toBe(doc);
    });

    it('leaves the document it was given as it was', () => {
        const doc = paragraph(text('Keep'));

        withDictatedText(doc, 'this');
        expect(doc).toEqual(paragraph(text('Keep')));
    });
});
