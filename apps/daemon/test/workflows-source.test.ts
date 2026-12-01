import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    checkWorkflowBody,
    isWorkflowName,
    MAX_SOURCE_BYTES,
    parseWorkflow,
    resolveSource,
    WorkflowSourceError,
} from '../src/workflows/source';

/** What `parseWorkflow` fails with, as `[line, message]`. */
function failure(source: string): [number, string] {
    try {
        parseWorkflow(source);
    } catch (error) {
        expect(error).toBeInstanceOf(WorkflowSourceError);

        return [(error as WorkflowSourceError).line, (error as WorkflowSourceError).message];
    }

    throw new Error('The source was accepted');
}

const BODY = "\nphase('Review');\nreturn await agent('x');\n";

function script(meta: string, body = BODY): string {
    return `export const meta = ${meta};${body}`;
}

describe('parseWorkflow', () => {
    test('reads the example of the spec', () => {
        const source = `export const meta = {
    name: 'review-change',                       // required, lower-case kebab-case, 1 to 64 characters
    description: 'Review a change and verify the findings', // required, one line
    whenToUse: 'After a change touches several packages',    // optional
    phases: [{ title: 'Review', detail: 'One review per area' }, { title: 'Verify' }], // optional, ordered
    inputSchema: { type: 'object', properties: { areas: { type: 'array', items: { type: 'string' } } }, required: ['areas'] },
    outputSchema: { type: 'array' },             // optional, BB: the returned value is checked against it
};

phase('Review');
const reviews = await pipeline(args.areas, area => agent(\`Review \${area}\`, { label: \`review:\${area}\`, phase: 'Review' }));
return reviews.filter(Boolean);
`;
        const { meta, body } = parseWorkflow(source);

        expect(meta).toEqual({
            name: 'review-change',
            description: 'Review a change and verify the findings',
            whenToUse: 'After a change touches several packages',
            phases: [{ title: 'Review', detail: 'One review per area' }, { title: 'Verify' }],
            inputSchema: {
                type: 'object',
                properties: { areas: { type: 'array', items: { type: 'string' } } },
                required: ['areas'],
            },
            outputSchema: { type: 'array' },
        });
        expect(body.trimStart()).toStartWith("phase('Review');");
    });

    test('keeps the line of every line of the body', () => {
        const source = `// A comment first
export const meta = {
    name: 'lines',
    description: 'Lines keep their numbers',
};

const a = 1;
return a;`;
        const { body } = parseWorkflow(source);
        const lines = body.split('\n');

        expect(lines).toHaveLength(source.split('\n').length);
        expect(lines[6]).toBe('const a = 1;');
        expect(lines[7]).toBe('return a;');
        expect(lines.slice(0, 5).every(line => line.trim() === '')).toBe(true);
    });

    test('accepts meta without a semicolon, as Claude Code writes it, and with one', () => {
        expect(
            parseWorkflow("export const meta = { name: 'a', description: 'd' }\nphase('x')\nreturn 1").meta.name
        ).toBe('a');
        expect(parseWorkflow("export const meta = { name: 'a', description: 'd' };\nreturn 1").meta.name).toBe('a');
        expect(parseWorkflow("export const meta = { name: 'a', description: 'd' }; return 1").body).toEndWith(
            ' return 1'
        );
    });

    test('reads comments, trailing commas, quoted keys, both quotes and template strings without ${}', () => {
        const { meta } = parseWorkflow(`/* header */ export /* a */ const /* b */ meta = /* c */ {
    // the name
    "name": "quoted-keys", /* inline */
    'description': \`one line\`,
    phases: [
        { title: 'A', },
    ],
};
return 1;`);

        expect(meta).toEqual({ name: 'quoted-keys', description: 'one line', phases: [{ title: 'A' }] });
    });

    test('reads escapes, numbers and the other literals', () => {
        const { meta } = parseWorkflow(
            script(`{
    name: 'values',
    description: 'tab\\there \\u00e9 \\u{1F600} \\x41 \\' \\\\ \\
continued',
    phases: [],
    inputSchema: { type: 'number', minimum: -1.5, maximum: +2e3, default: .5, examples: [0, -0, true, false, null] },
}`)
        );

        expect(meta.description).toBe("tab\there é \u{1F600} A ' \\ continued");
        expect(meta.inputSchema).toEqual({
            type: 'number',
            minimum: -1.5,
            maximum: 2000,
            default: 0.5,
            examples: [0, -0, true, false, null],
        });
    });

    test('reads a line break in a template string as one newline, whatever the file writes', () => {
        const { meta } = parseWorkflow(
            "export const meta = { name: 'a', description: 'd', whenToUse: `one\r\ntwo\rthree` };\nreturn 1;"
        );

        expect(meta.whenToUse).toBe('one\ntwo\nthree');
    });

    test('allows a leading byte order mark and Windows line endings', () => {
        const { meta, body } = parseWorkflow(
            "\uFEFFexport const meta = {\r\n  name: 'crlf',\r\n  description: 'd',\r\n};\r\nreturn 1;\r\n"
        );

        expect(meta.name).toBe('crlf');
        expect(body.split('\n')[4]).toBe('return 1;\r');
    });

    test('gives phases an empty list when there are none', () => {
        expect(parseWorkflow(script("{ name: 'a', description: 'd' }")).meta.phases).toEqual([]);
    });

    describe('refuses what is not a literal, with the line', () => {
        test.each([
            ['a variable', "name: 'a', description: DESCRIPTION", 3, 'DESCRIPTION is a name, not a value'],
            ['a call', "name: 'a', description: String('d')", 3, 'String is a name, not a value'],
            ['a template with ${}', "name: 'a', description: `d ${1}`", 3, '${...}'],
            ['a spread', "name: 'a', ...other", 3, 'spread'],
            ['a computed key', "[key]: 1, name: 'a'", 3, 'computed key'],
            ['a shorthand property', "name: 'a', description", 3, 'as `key: value`'],
            ['a method', "name: 'a', description() {}", 3, 'as `key: value`'],
            ['undefined', "name: 'a', description: undefined", 3, 'undefined is a name'],
            ['a function', "name: 'a', description: () => 1", 3, 'unexpected "("'],
            ['a regular expression', "name: 'a', description: /x/", 3, 'unexpected "/"'],
            ['an unterminated string', "name: 'a', description: 'oops", 3, 'never closed'],
            ['a missing comma', "name: 'a' description: 'd'", 3, 'Expected ","'],
            ['an empty array slot', "name: 'a', description: 'd', phases: [,]", 3, 'empty array slot'],
            ['a repeated key', "name: 'a', name: 'b', description: 'd'", 3, 'written twice'],
            ['a prototype key', "name: 'a', constructor: 1, description: 'd'", 3, 'cannot have the key "constructor"'],
            [
                'a number it cannot read',
                "name: 'a', description: 'd', inputSchema: { minimum: 0x10 }",
                3,
                'not a number',
            ],
            [
                'a number that is too large',
                "name: 'a', description: 'd', inputSchema: { minimum: 1e999 }",
                3,
                'too large',
            ],
        ])('%s', (_name, fields, line, message) => {
            // The literal starts on line 2, so the fields are on line 3.
            const source = `// first line\nexport const meta = {\n${fields}\n};\nreturn 1;`;

            expect(failure(source)).toEqual([line, expect.stringContaining(message)]);
        });
    });

    test('names the line of a problem deep in the literal', () => {
        const source = `export const meta = {
    name: 'a',
    description: 'd',
    phases: [
        { title: 'One' },
        { title: 'Two', note: 'x' },
    ],
};
return 1;`;

        expect(failure(source)).toEqual([6, 'meta.phases[1].note is not supported']);
    });

    test('names the line of an unterminated comment and of an unterminated literal', () => {
        expect(failure("\n\nexport const meta = { name: 'a', description: 'd' } /* never closed\nreturn 1")).toEqual([
            3,
            'This comment is never closed',
        ]);
        expect(failure("export const meta = {\n name: 'a',\n description: 'd'")).toEqual([3, 'meta is never closed']);
    });

    test('allows meta nested 64 levels deep, which the field then refuses for what it holds, and 65 not at all', () => {
        const nested = (levels: number) =>
            `export const meta = { name: 'a', description: 'd', phases: ${'['.repeat(levels)}${']'.repeat(levels)} };\nreturn 1`;

        // `phases` is the first level, so 64 arrays is 64 levels below the object.
        expect(failure(nested(64))[1]).toBe('meta.phases[0] must be an object with a title');
        expect(failure(nested(65))[1]).toContain('deeper than 64');
    });

    test('refuses meta nested too deeply instead of overflowing the stack', () => {
        const [line, message] = failure(
            `export const meta = { name: 'a', description: 'd', inputSchema: ${'['.repeat(300)}${']'.repeat(300)} };\nreturn 1`
        );

        expect(line).toBe(1);
        expect(message).toContain('deeper than 64');
    });

    describe('refuses a script that does not start with meta', () => {
        test.each([
            ['no meta', 'return 1;', 1],
            ['statements before meta', "const a = 1;\nexport const meta = { name: 'a', description: 'd' };", 1],
            ['a default export', 'export default {};', 1],
            ['meta without export', "const meta = { name: 'a', description: 'd' };\nreturn 1", 1],
            ['another binding', "export const info = { name: 'a', description: 'd' };", 1],
            ['let instead of const', "export let meta = { name: 'a', description: 'd' };", 1],
            ['an empty file', '', 1],
        ])('%s', (_name, source, line) => {
            const [at, message] = failure(source);

            expect(at).toBe(line);
            expect(message).toBe('A workflow starts with `export const meta = { ... }`');
        });

        test('a meta that is not an object', () => {
            expect(failure('export const meta = [];\nreturn 1')).toEqual([
                1,
                'meta must be an object literal: `export const meta = { ... }`',
            ]);
            expect(failure("export const meta = 'x';\nreturn 1")[1]).toContain('object literal');
        });

        test('code after meta on the same line without a semicolon, or a line that continues it', () => {
            expect(failure("export const meta = { name: 'a', description: 'd' } return 1")).toEqual([
                1,
                'Expected ";" or a line break after meta',
            ]);

            for (const next of ['(1)', '[0]', '.x', '+ 1', '`t`', '/ 2', 'in x', 'instanceof X', '!= 1']) {
                expect(failure(`export const meta = { name: 'a', description: 'd' }\n${next}`)[1]).toContain(
                    'end meta with ";"'
                );
            }
        });
    });

    describe('checks the fields of meta', () => {
        test.each([
            ['a missing name', "{ description: 'd' }", 'meta.name is missing'],
            ['a missing description', "{ name: 'a' }", 'meta.description is missing'],
            ['a name that is not a string', "{ name: 1, description: 'd' }", 'meta.name must be a non-empty string'],
            ['an empty description', "{ name: 'a', description: '  ' }", 'meta.description must be a non-empty string'],
            ['a description of two lines', "{ name: 'a', description: `a\nb` }", 'meta.description must be one line'],
            ['an upper-case name', "{ name: 'Review', description: 'd' }", 'lower-case kebab-case'],
            ['a name with a slash', "{ name: 'a/b', description: 'd' }", 'lower-case kebab-case'],
            ['a name with a double hyphen', "{ name: 'a--b', description: 'd' }", 'lower-case kebab-case'],
            ['a name over 64 characters', `{ name: '${'a'.repeat(65)}', description: 'd' }`, 'lower-case kebab-case'],
            ['an unknown field', "{ name: 'a', description: 'd', owner: 'me' }", 'meta.owner is not a known field'],
            ['phases that are not a list', "{ name: 'a', description: 'd', phases: {} }", 'meta.phases must be a list'],
            [
                'a phase that is not an object',
                "{ name: 'a', description: 'd', phases: ['x'] }",
                'meta.phases[0] must be an object',
            ],
            [
                'a phase without a title',
                "{ name: 'a', description: 'd', phases: [{}] }",
                'meta.phases[0].title is missing',
            ],
            [
                'an empty phase title',
                "{ name: 'a', description: 'd', phases: [{ title: '' }] }",
                'meta.phases[0].title must be a non-empty string',
            ],
            [
                'a repeated phase title',
                "{ name: 'a', description: 'd', phases: [{ title: 'A' }, { title: 'A' }] }",
                'repeats the phase "A"',
            ],
            [
                'a phase detail that is not text',
                "{ name: 'a', description: 'd', phases: [{ title: 'A', detail: 1 }] }",
                'meta.phases[0].detail',
            ],
            [
                'a phase model',
                "{ name: 'a', description: 'd', phases: [{ title: 'A', model: 'opus' }] }",
                'meta.phases[0].model is not supported: pass model to agent() instead',
            ],
            [
                'an empty whenToUse',
                "{ name: 'a', description: 'd', whenToUse: '' }",
                'meta.whenToUse must be a non-empty string',
            ],
        ])('%s', (_name, meta, message) => {
            expect(failure(script(meta))[1]).toContain(message);
        });

        test('names the line of the field', () => {
            expect(
                failure("export const meta = {\n  name: 'a',\n  description: 'd',\n  owner: 'x',\n};\nreturn 1")
            ).toEqual([4, expect.stringContaining('meta.owner')]);
            expect(failure("export const meta = {\n  name: 'Bad',\n  description: 'd',\n};\nreturn 1")[0]).toBe(2);
        });

        test('checks inputSchema and outputSchema with the schema subset, at the line of the field', () => {
            const source = `export const meta = {
    name: 'a',
    description: 'd',
    inputSchema: { type: 'object' },
    outputSchema: { type: 'array', items: { pattern: 'x' } },
};
return 1;`;

            expect(failure(source)).toEqual([
                5,
                'meta.outputSchema.items.pattern is not supported: regular expressions can backtrack without end',
            ]);
        });
    });

    test('refuses a body that is empty', () => {
        expect(failure("export const meta = { name: 'a', description: 'd' };\n  \n")).toEqual([
            1,
            'The workflow has no code after meta',
        ]);
    });

    describe('checks the text of the source', () => {
        test('refuses a control character and says where', () => {
            expect(
                failure(`export const meta = { name: 'a', description: 'd' };\nreturn 1;\nconst a = '\u0007';`)
            ).toEqual([3, 'The workflow source has the control character U+0007']);
            expect(failure(`export const meta = { name: 'a', description: 'd\u0000' };`)[1]).toContain('U+0000');
        });

        test('refuses the bidirectional overrides that make code read differently from how it runs', () => {
            expect(
                failure(`export const meta = { name: 'a', description: 'd' };\nconst a = "\u202Eadmin";`)[1]
            ).toContain('U+202E');
            expect(failure(`export const meta = { name: 'a', description: 'd' };\nconst a = "\u2066";`)[1]).toContain(
                'U+2066'
            );
        });

        test('keeps tab, newline and carriage return, and ordinary non-ASCII text', () => {
            expect(() =>
                parseWorkflow("export const meta = { name: 'a', description: 'café \u{1F600}' };\r\n\treturn 1;")
            ).not.toThrow();
        });

        test('refuses text that is not well-formed Unicode', () => {
            expect(
                failure(
                    `export const meta = { name: 'a', description: 'd' };\nconst a = '${String.fromCharCode(0xd800)}';`
                )[1]
            ).toContain('well-formed');
        });

        test('refuses the control characters of the C1 block, which editors draw as nothing', () => {
            expect(failure(`export const meta = { name: 'a', description: 'd' };\nconst a = '\u0085';`)[1]).toContain(
                'U+0085'
            );
            expect(failure(`export const meta = { name: 'a', description: 'd' };\nconst a = '\u009f';`)[1]).toContain(
                'U+009F'
            );
            expect(failure(`export const meta = { name: 'a', description: 'd' };\nconst a = '\u007f';`)[1]).toContain(
                'U+007F'
            );
            // U+00A0, the first character after the block, is a space.
            expect(() =>
                parseWorkflow(`export const meta = { name: 'a', description: 'd' };\nreturn '\u00a0';`)
            ).not.toThrow();
        });

        test('takes a source of exactly 512 KiB in bytes, and refuses one more', () => {
            const head = "export const meta = { name: 'a', description: 'd' };\nreturn 1;\n// ";
            const fill = (bytes: number) =>
                head + '\u00e9'.repeat((bytes - head.length) / 2) + (bytes % 2 === head.length % 2 ? '' : 'x');

            expect(MAX_SOURCE_BYTES).toBe(524288);
            expect(Buffer.byteLength(fill(524288))).toBe(524288);
            expect(() => parseWorkflow(fill(524288))).not.toThrow();
            expect(failure(`${fill(524288)}x`)).toEqual([
                1,
                'The workflow source is 524289 bytes, over the limit of 524288',
            ]);
        });

        test('refuses a source over 512 KiB', () => {
            const source = `export const meta = { name: 'a', description: 'd' };\nconst a = '${'x'.repeat(MAX_SOURCE_BYTES)}';`;

            expect(failure(source)).toEqual([1, expect.stringContaining('over the limit')]);
        });

        test('counts lines at line feeds only, as the engine that reports errors does', () => {
            const separator = String.fromCharCode(0x2028);
            const [line] = failure(
                `export const meta = {\r  name: 'a',${separator}  description: 'd',\n  owner: 1,\n};\nreturn 1;`
            );

            expect(line).toBe(2);
        });
    });
});

describe('checkWorkflowBody', () => {
    test('accepts a body that compiles, with await and return at the top', async () => {
        const { body } = parseWorkflow(
            script("{ name: 'a', description: 'd' }", "\nconst x = await agent('a');\nreturn x;\n")
        );

        expect(await checkWorkflowBody(body)).toEqual([]);
    });

    test('reports a syntax error at its line in the file', async () => {
        const source = `export const meta = {
    name: 'a',
    description: 'd',
};

const a = 1;
const b = ;
return a;`;

        expect(await checkWorkflowBody(parseWorkflow(source).body)).toEqual([
            { line: 7, message: expect.stringContaining('SyntaxError') },
        ]);
    });

    test('refuses import and export statements in the body', async () => {
        for (const line of ["import fs from 'fs';", 'export const x = 1;', 'export default 1;']) {
            const { body } = parseWorkflow(script("{ name: 'a', description: 'd' }", `\n${line}\nreturn 1;`));
            const problems = await checkWorkflowBody(body);

            expect(problems).toHaveLength(1);
            expect(problems[0].line).toBe(2);
        }
    });

    test('refuses TypeScript syntax', async () => {
        const { body } = parseWorkflow(
            script("{ name: 'a', description: 'd' }", '\nconst a: string = "x";\nreturn a;')
        );

        expect((await checkWorkflowBody(body))[0].line).toBe(2);
    });

    test('does not run the script', async () => {
        const { body } = parseWorkflow(script("{ name: 'a', description: 'd' }", '\nwhile (true) {}\n'));

        expect(await checkWorkflowBody(body)).toEqual([]);
    });

    test('stops a hostile nesting with an error instead of overflowing', async () => {
        const problems = await checkWorkflowBody(`return ${'['.repeat(200000)}1${']'.repeat(200000)};`);

        expect(problems).toEqual([{ line: 1, message: expect.stringContaining('nests code or calls deeper') }]);
    });
});

describe('workflow names', () => {
    test.each(['a', 'review-change', 'v2-check', '2fa', 'a'.repeat(64)])('accepts %s', name => {
        expect(isWorkflowName(name)).toBe(true);
    });

    test.each(['', 'Review', 'a/b', 'a_b', '-a', 'a-', 'a--b', 'a b', '..', 'a.js', 'a'.repeat(65)])(
        'refuses %p',
        name => {
            expect(isWorkflowName(name)).toBe(false);
        }
    );
});

describe('resolveSource', () => {
    const roots: string[] = [];

    afterAll(() => {
        for (const root of roots) {
            rmSync(root, { recursive: true, force: true });
        }
    });

    function folder(): { root: string; outside: string } {
        const base = realpathSync(mkdtempSync(join(tmpdir(), 'clowdy-workflow-source-')));
        const root = join(base, 'project');
        const outside = join(base, 'secrets');

        mkdirSync(join(root, '.clowdy', 'workflows'), { recursive: true });
        mkdirSync(join(root, 'scripts'), { recursive: true });
        mkdirSync(outside);
        writeFileSync(join(root, 'scripts', 'one.js'), 'one');
        writeFileSync(join(root, '.clowdy', 'workflows', 'review-change.js'), 'named');
        writeFileSync(join(outside, 'secret.js'), 'secret');
        roots.push(base);

        return { root, outside };
    }

    const refused = async (promise: Promise<unknown>): Promise<string> => {
        try {
            await promise;
        } catch (error) {
            return (error as Error).message;
        }

        return 'accepted';
    };

    test('returns an inline script as it is', async () => {
        const { root } = folder();

        expect(await resolveSource({ script: 'export const meta = {}' }, root)).toEqual({
            source: 'export const meta = {}',
        });
    });

    test('reads a path relative to the folder and an absolute path inside it', async () => {
        const { root } = folder();

        expect(await resolveSource({ scriptPath: 'scripts/one.js' }, root)).toEqual({
            source: 'one',
            path: join(root, 'scripts', 'one.js'),
        });
        expect(await resolveSource({ scriptPath: join(root, 'scripts', 'one.js') }, root)).toMatchObject({
            source: 'one',
        });
        expect(await resolveSource({ scriptPath: './scripts/../scripts/one.js' }, root)).toMatchObject({
            source: 'one',
        });
    });

    test('reads a name from .clowdy/workflows', async () => {
        const { root } = folder();

        expect(await resolveSource({ name: 'review-change' }, root)).toEqual({
            source: 'named',
            path: join(root, '.clowdy', 'workflows', 'review-change.js'),
        });
    });

    test('works when the folder is reached through a symlink', async () => {
        const { root } = folder();
        const link = `${root}-link`;

        symlinkSync(root, link);
        expect((await resolveSource({ scriptPath: 'scripts/one.js' }, link)).source).toBe('one');
        expect((await resolveSource({ scriptPath: join(link, 'scripts', 'one.js') }, link)).source).toBe('one');
        expect((await resolveSource({ scriptPath: join(root, 'scripts', 'one.js') }, link)).source).toBe('one');
    });

    test('wants exactly one of script, scriptPath and name', async () => {
        const { root } = folder();
        const message = 'Give exactly one of script, scriptPath and name';

        expect(await refused(resolveSource({}, root))).toBe(message);
        expect(await refused(resolveSource({ script: 'a', name: 'b' }, root))).toBe(message);
        expect(await refused(resolveSource({ scriptPath: 'a', name: 'b', script: 'c' }, root))).toBe(message);
    });

    test('refuses a path that leaves the folder', async () => {
        const { root, outside } = folder();

        expect(await refused(resolveSource({ scriptPath: '../secrets/secret.js' }, root))).toContain(
            'outside the folder'
        );
        expect(await refused(resolveSource({ scriptPath: 'scripts/../../secrets/secret.js' }, root))).toContain(
            'outside the folder'
        );
        expect(await refused(resolveSource({ scriptPath: join(outside, 'secret.js') }, root))).toContain(
            'outside the folder'
        );
        expect(await refused(resolveSource({ scriptPath: '/etc/passwd' }, root))).toContain('outside the folder');
        expect(await refused(resolveSource({ scriptPath: '..' }, root))).toContain('outside the folder');
    });

    test('refuses an outside path the same way whether or not it exists', async () => {
        const { root } = folder();

        expect(await refused(resolveSource({ scriptPath: '../secrets/missing.js' }, root))).toBe(
            await refused(resolveSource({ scriptPath: '../secrets/secret.js' }, root)).then(text =>
                text.replace('secret.js', 'missing.js')
            )
        );
    });

    test('refuses a symlink that leaves the folder, to a file and to a folder', async () => {
        const { root, outside } = folder();

        symlinkSync(join(outside, 'secret.js'), join(root, 'scripts', 'leak.js'));
        symlinkSync(outside, join(root, 'scripts', 'dir'));
        symlinkSync(join(outside, 'secret.js'), join(root, '.clowdy', 'workflows', 'linked.js'));

        expect(await refused(resolveSource({ scriptPath: 'scripts/leak.js' }, root))).toContain(
            'leads outside the folder'
        );
        expect(await refused(resolveSource({ scriptPath: 'scripts/dir/secret.js' }, root))).toContain(
            'leads outside the folder'
        );
        expect(await refused(resolveSource({ name: 'linked' }, root))).toContain('leads outside the folder');
    });

    test('follows a symlink that stays inside the folder', async () => {
        const { root } = folder();

        symlinkSync(join(root, 'scripts', 'one.js'), join(root, 'scripts', 'alias.js'));
        expect((await resolveSource({ scriptPath: 'scripts/alias.js' }, root)).source).toBe('one');
    });

    test('refuses a missing file, a folder and a missing name', async () => {
        const { root } = folder();

        expect(await refused(resolveSource({ scriptPath: 'scripts/nothing.js' }, root))).toBe(
            'No file at scripts/nothing.js in the folder'
        );
        expect(await refused(resolveSource({ name: 'nothing' }, root))).toBe('No workflow named nothing in the folder');
        expect(await refused(resolveSource({ scriptPath: 'scripts' }, root))).toBe('scripts is not a file');
    });

    test('refuses a name with a slash or that is not lower-case kebab-case', async () => {
        const { root } = folder();

        for (const name of ['../review-change', 'a/b', 'Review', 'review_change', '.', 'a b']) {
            expect(await refused(resolveSource({ name }, root))).toContain('lower-case kebab-case');
        }

        expect(await refused(resolveSource({ name: '' }, root))).toContain('non-empty');
    });

    test('refuses an empty path and a path with a NUL character', async () => {
        const { root } = folder();

        expect(await refused(resolveSource({ scriptPath: '' }, root))).toContain('non-empty');
        expect(await refused(resolveSource({ scriptPath: 'scripts/one.js\0.txt' }, root))).toContain('NUL');
    });

    test('refuses a file over 512 KiB, and an inline script over it', async () => {
        const { root } = folder();

        writeFileSync(join(root, 'scripts', 'big.js'), 'x'.repeat(MAX_SOURCE_BYTES + 1));
        writeFileSync(join(root, 'scripts', 'edge.js'), 'x'.repeat(MAX_SOURCE_BYTES));

        expect(await refused(resolveSource({ scriptPath: 'scripts/big.js' }, root))).toContain('over the limit');
        expect((await resolveSource({ scriptPath: 'scripts/edge.js' }, root)).source).toHaveLength(MAX_SOURCE_BYTES);
        expect(await refused(resolveSource({ script: 'x'.repeat(MAX_SOURCE_BYTES + 1) }, root))).toContain(
            'over the limit'
        );
    });

    test('counts the limit in bytes, not characters', async () => {
        const { root } = folder();

        expect(await refused(resolveSource({ script: 'é'.repeat(MAX_SOURCE_BYTES / 2 + 1) }, root))).toContain(
            'over the limit'
        );
    });

    test('refuses a file that is not UTF-8', async () => {
        const { root } = folder();

        writeFileSync(join(root, 'scripts', 'latin.js'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
        expect(await refused(resolveSource({ scriptPath: 'scripts/latin.js' }, root))).toBe(
            'scripts/latin.js is not valid UTF-8 text'
        );
    });

    // `mkfifo` is POSIX only. Opening a named pipe for reading waits for a writer, so a pipe named like a workflow must be refused without being opened blocking.
    test.skipIf(process.platform === 'win32')(
        'refuses a named pipe at once instead of waiting for a writer',
        async () => {
            const { root } = folder();

            execFileSync('mkfifo', [join(root, 'scripts', 'pipe.js')]);
            symlinkSync(join(root, 'scripts', 'pipe.js'), join(root, '.clowdy', 'workflows', 'pipe-link.js'));

            expect(await refused(resolveSource({ scriptPath: 'scripts/pipe.js' }, root))).toBe(
                'scripts/pipe.js is not a file'
            );
            expect(await refused(resolveSource({ name: 'pipe-link' }, root))).toBe('pipe-link is not a file');
        }
    );

    test('refuses a folder that does not exist', async () => {
        expect(
            await refused(resolveSource({ scriptPath: 'a.js' }, join(tmpdir(), 'clowdy-no-such-folder-0')))
        ).toContain('does not exist');
    });
});
