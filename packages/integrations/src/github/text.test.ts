import { describe, expect, it } from 'vitest';

import { isTagged, quiet } from './text';

describe('a tag in a comment', () => {
    it.each([
        '@clowdy please review',
        'Hey @Clowdy, look',
        '(@clowdy)',
        'done.\n\n@clowdy\n',
        '> quoted\n\n@clowdy yes',
        '`code` @clowdy `more`',
        'a ` alone @clowdy',
        '```\ncode\n```\n@clowdy',
        '<!-- note --> @clowdy',
    ])('counts in %j', text => expect(isTagged(text, 'clowdy')).toBe(true));

    it.each([
        'clowdy please',
        '@clowdy-dev please',
        '@clowdyy',
        '@clowdy/team',
        'mail@clowdy.app',
        '`@clowdy`',
        '``a ` @clowdy``',
        '```\n@clowdy\n```',
        '~~~ts\n@clowdy\n```\n~~~',
        '```\n@clowdy never closed',
        '> @clowdy wrote',
        'a\n  > @clowdy wrote',
        '<!-- @clowdy -->',
        '<!-- @clowdy never closed',
        '@clow`x`dy',
    ])('does not count in %j', text => expect(isTagged(text, 'clowdy')).toBe(false));

    it('is found in no more time than the length of the text asks for', () => {
        const hard = [
            '`'.repeat(65_000),
            '` `` '.repeat(13_000),
            '<!-- '.repeat(13_000),
            '@'.repeat(65_000),
            '>\n'.repeat(32_000),
        ];
        const sizes = Array.from({ length: 360 }, (_, at) => '`'.repeat(at + 1)).join(' ');
        const started = performance.now();
        for (const text of [...hard, sizes]) isTagged(text, 'clowdy');
        expect(performance.now() - started).toBeLessThan(2000);
    });
});

describe('the words of a reply', () => {
    it('call nobody and command no bot, and leave code as it is', () => {
        const text = 'Thanks @ann and @acme/team\n/deploy now\nUse `@Input` and a/b\n```\n@Input()\n/usr/bin\n```\n';
        expect(quiet(text)).toBe(
            'Thanks @\u200Bann and @\u200Bacme/team\n/\u200Bdeploy now\nUse `@Input` and a/b\n```\n@Input()\n/usr/bin\n```\n'
        );
        expect(isTagged(quiet('@clowdy again'), 'clowdy')).toBe(false);
    });
});
