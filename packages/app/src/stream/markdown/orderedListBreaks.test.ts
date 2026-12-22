import { describe, expect, it } from 'vitest';

import { separateOrderedLists } from './orderedListBreaks';

describe('separateOrderedLists', () => {
    it('starts a list that continues the numbering right under a line of text', () => {
        const text = [
            '**Editor**',
            '1. One',
            '2. Two',
            '',
            '**Section (`a.ts`, `b.js`)**',
            '3. Three',
            '4. Four',
            '',
            'Outro',
        ].join('\n');

        expect(separateOrderedLists(text)).toBe(
            [
                '**Editor**',
                '1. One',
                '2. Two',
                '',
                '**Section (`a.ts`, `b.js`)**',
                '',
                '3. Three',
                '4. Four',
                '',
                'Outro',
            ].join('\n')
        );
    });

    it('accepts the parenthesis delimiter', () => {
        expect(separateOrderedLists('Next\n12) Item')).toBe('Next\n\n12) Item');
    });

    it.each([
        ['a list that starts at 1', 'Steps\n1. One\n2. Two'],
        ['items inside a list', '1. One\n   more\n3. Three'],
        ['a lazy line inside a list', '- One\nlazy\n3. Three'],
        ['a year inside a sentence', 'It happened in\n2024.Then more'],
        ['a number of four digits', 'In\n2024. Then more'],
        ['indented code', '    code\n3. Three'],
        ['a quote', '> Quoted\n3. Three'],
        ['HTML', '<div>\n3. Three'],
        ['a fenced block', '```\nText\n3. Three\n```'],
        ['a fenced block holding an indented fence', '```md\n    ```\nText\n3. Three\n```'],
        ['an item already after a blank line', 'Text\n\n3. Three'],
    ])('leaves %s alone', (_, text) => {
        expect(separateOrderedLists(text)).toBe(text);
    });

    it('starts the list after a fenced block closes', () => {
        expect(separateOrderedLists('```\ncode\n```\nText\n3. Three')).toBe('```\ncode\n```\nText\n\n3. Three');
    });
});
