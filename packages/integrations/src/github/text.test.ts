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
        '- a\n\n  @clowdy look',
        '10. a\n\n    @clowdy look',
        '- a\n  - b\n\n    @clowdy look',
        'a\n    @clowdy look',
        '-\n  @clowdy look',
        '- > quoted\n\n@clowdy look',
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
        '    @clowdy',
        'a\n\n\t@clowdy\n\n    @clowdy',
        '# a\n    @clowdy',
        'a\n---\n    @clowdy',
        '- - -\n    @clowdy',
        '-     @clowdy',
        '- a\n\n      @clowdy',
        '1. a\n\n\t   @clowdy',
        '- a\n\nb\n\n    @clowdy',
        '- > @clowdy wrote',
        '1. a\n   > @clowdy wrote',
        '- a\n  - b\n\n    > @clowdy wrote',
        '- `a\n- `@clowdy`',
    ])('does not count in %j', text => expect(isTagged(text, 'clowdy')).toBe(false));

    it('and a reply are read in no more time than the length of the text asks for', () => {
        const size = 64_000;
        const hard = [
            ...['`', '` `` ', '`<!-- -->', 'a `<!--`\n', '```\n', '~~~a\n', '- ```\na\n'],
            ...['<!-- ', 'a <!--\n', 'a <!-- -->\n', '<!--\n-->\n', '-->\n'],
            ...['@', '&#0', '/a\n', '\n', 'a\n', '\r', '\u2028', ' ', '\t', '    a\n'],
            ...['- ', '- a\n', '1. ', '- - -\n', '-', '===\n', '# a\n', '>\n', '- > a\n', '<a>\n', '[a](`) '],
        ].map(each => each.repeat(size / each.length));
        const sizes = Array.from({ length: 360 }, (_, at) => '`'.repeat(at + 1)).join(' ');
        const deep = `${'- '.repeat(size / 4)}a\n${'a\n'.repeat(size / 4)}`;
        const slow = [...hard, sizes, deep].filter(text => {
            // The best of three, since the computer can be busy with something else.
            const times = [1, 2, 3].map(() => {
                const started = performance.now();
                isTagged(text, 'clowdy');
                quiet(text);
                return performance.now() - started;
            });
            return Math.min(...times) > 250;
        });
        expect(slow.map(text => text.slice(0, 10))).toEqual([]);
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
