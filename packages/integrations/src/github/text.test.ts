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
        '- ```\n  code\n  ```\n\n@clowdy look',
        '- ```\n  code\n@clowdy look',
        '10. ```\n    code\n    ```\n@clowdy look',
        '<!--\n> quoted\n```\n-->\n@clowdy look',
        '`<!--` @clowdy',
        'a <!-- b\n\n@clowdy look',
        '```\n<!--\n```\n@clowdy look',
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
        '- ```\n  @clowdy\n  ```',
        '1. - ```\n     @clowdy\n     ```',
        '<!--\n> quoted\n@clowdy\n-->',
        '<!--\n```\n-->\n<!--\n@clowdy\n-->',
        'a `b\n@clowdy` c',
    ])('does not count in %j', text => expect(isTagged(text, 'clowdy')).toBe(false));

    it('and a reply are read in no more time than the length of the text asks for', () => {
        const hard = [
            '`'.repeat(65_000),
            '` `` '.repeat(13_000),
            '<!-- '.repeat(13_000),
            '@'.repeat(65_000),
            '>\n'.repeat(32_000),
            '\n'.repeat(65_000),
            '\u2028'.repeat(65_000),
            ' '.repeat(65_000),
            'a <!--\n'.repeat(9000),
            '`<!-- -->'.repeat(7000),
            '- '.repeat(32_000),
            '```\n'.repeat(16_000),
            '~~~a\n'.repeat(13_000),
            '&#0'.repeat(20_000),
        ];
        const sizes = Array.from({ length: 360 }, (_, at) => '`'.repeat(at + 1)).join(' ');
        const started = performance.now();
        for (const text of [...hard, sizes]) {
            isTagged(text, 'clowdy');
            quiet(text);
        }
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

    // Each of these GitHub shows as words, where a simpler reader sees code.
    it.each([
        '> @ann',
        '<!-- a\n\n@ann',
        'a <!-- b @ann',
        '- ```\n  code\n@ann\n- ```',
        '- a\n  ```\n@ann\n  ```',
        '2. ```\n@ann\n```',
        '```\n@ann never closed',
        '```\na\n``` \u00a0\n```\n@ann\n```',
        '```\ra\r```\r@ann\r```',
        '<div>\n```\n@ann\n```',
        'a ` b\n\n@ann `',
        'a `\nb `@ann`',
        '\\`@ann`',
        '[a](`) @ann `',
        'https://a.b/` @ann `',
        '| ` | @ann ` |',
        '<a title="`"> @ann `',
        '&#64;ann',
        '&commat;ann',
        '@&#97;nn',
    ])('calls nobody in %j', text => expect(quiet(text)).not.toMatch(/@(?!\u200B)|&(?:#64|commat);/));

    it('leaves closed code alone, also after something that is none', () => {
        for (const text of ['a `@b/c` d', '```ts\nimport "@b/c";\n```', '~~~\n```\n@b\n~~~', 'a `b\n\nc `@d`'])
            expect(quiet(text)).toBe(text);
    });
});
