import { describe, expect, it } from 'vitest';

import { headingLabel, splitThought, thoughtLabel } from './reasoning';

describe('splitThought', () => {
    it('extracts a heading and preserves the following reasoning and headings', () => {
        expect(splitThought('**Checking tests**\n\nDetails\n\n**Next step**')).toEqual({
            title: 'Checking tests',
            body: 'Details\n\n**Next step**',
        });
        expect(splitThought('**Checking tests**')).toEqual({ title: 'Checking tests', body: '' });
    });

    it('leaves incomplete headings and inline bold text intact', () => {
        expect(splitThought('**Checking')).toEqual({ body: '**Checking' });
        expect(splitThought('**Checking** the tests')).toEqual({ body: '**Checking** the tests' });
        expect(splitThought('Text\n\n**Heading**')).toEqual({ body: 'Text\n\n**Heading**' });
    });
});

describe('headingLabel', () => {
    it('replaces Thought and keeps a dollar sign in the heading as text', () => {
        expect(headingLabel('Thought 2s', 'Match $&')).toBe('Match $& 2s');
        expect(headingLabel('Thought 2s', "Tail $'")).toBe("Tail $' 2s");
        expect(headingLabel('Thought 2s', 'Prefix $`')).toBe('Prefix $` 2s');
        expect(headingLabel('Thought 2s', 'Price $$')).toBe('Price $$ 2s');
        expect(headingLabel('Thought', 'Checking tests')).toBe('Checking tests');
        expect(headingLabel('Thought 1m 5s', 'Checking tests')).toBe('Checking tests 1m 5s');
        expect(headingLabel('Thinking…', 'Checking tests')).toBe('Thinking…');
    });
});

describe('thoughtLabel', () => {
    it('says it is thinking while the thought goes on, whatever time it has', () => {
        expect(thoughtLabel(false)).toBe('Thinking…');
        expect(thoughtLabel(false, 4000)).toBe('Thinking…');
    });

    it('names the seconds a finished thought took', () => {
        expect(thoughtLabel(true, 1000)).toBe('Thought 1s');
        expect(thoughtLabel(true, 3400)).toBe('Thought 3s');
        expect(thoughtLabel(true, 59_400)).toBe('Thought 59s');
    });

    it('says only that it thought when it took under a second or the time is not known', () => {
        expect(thoughtLabel(true, 999)).toBe('Thought');
        expect(thoughtLabel(true, 0)).toBe('Thought');
        expect(thoughtLabel(true)).toBe('Thought');
        expect(thoughtLabel(true, Number.NaN)).toBe('Thought');
    });

    it('counts minutes and hours past a minute', () => {
        expect(thoughtLabel(true, 60_000)).toBe('Thought 1m');
        expect(thoughtLabel(true, 125_000)).toBe('Thought 2m 5s');
        expect(thoughtLabel(true, 3_600_000)).toBe('Thought 1h');
        expect(thoughtLabel(true, 4_200_000)).toBe('Thought 1h 10m');
    });
});
