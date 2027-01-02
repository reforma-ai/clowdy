import { describe, expect, test } from 'bun:test';

import { classify, isSafeClowdyCommand, optionFor, paramsOfV2 } from '../src/engine/acp/permission';

import type { PermissionOption } from '../src/engine/acp/permission';

const OPTIONS: PermissionOption[] = [
    { optionId: 'reject', kind: 'reject_once' },
    { optionId: 'always', kind: 'allow_always' },
    { optionId: 'once', kind: 'allow_once' },
];

describe('classify', () => {
    test('a command is its text, from a string or a list of words, with the folder it runs in', () => {
        expect(
            classify({
                toolCall: {
                    toolCallId: 'c1',
                    title: 'Run ls',
                    kind: 'execute',
                    rawInput: { command: 'ls -la', cwd: '/work' },
                },
                options: OPTIONS,
            })
        ).toEqual({
            toolCallId: 'c1',
            title: 'Run ls',
            subject: { kind: 'command', command: 'ls -la', cwd: '/work' },
            decisions: ['allow_once', 'allow_always', 'reject'],
            key: 'command:ls -la',
        });
        expect(
            classify({
                toolCall: { title: 'Run', kind: 'execute', rawInput: { command: ['git', 'status', '--short'] } },
                options: OPTIONS,
            }).subject
        ).toEqual({ kind: 'command', command: 'git status --short' });
        expect(
            classify({ toolCall: { title: 'Run', kind: 'execute', rawInput: { cmd: 'pwd' } }, options: OPTIONS })
                .subject
        ).toEqual({ kind: 'command', command: 'pwd' });
        expect(
            classify({
                toolCall: {
                    title: 'Run',
                    kind: 'execute',
                    rawInput: { CommandLine: 'git status', toolSummary: 'Check status' },
                },
                options: OPTIONS,
            }).subject
        ).toEqual({ kind: 'command', command: 'git status' });
    });

    test('a command that says nothing of its text is shown by the title the agent gave it', () => {
        expect(classify({ toolCall: { title: 'bun test', kind: 'execute' }, options: OPTIONS }).subject).toEqual({
            kind: 'command',
            command: 'bun test',
        });
    });

    test('a change to files is its paths, from the locations, the diffs and the input, each once', () => {
        const request = classify({
            toolCall: {
                title: 'Edit',
                kind: 'edit',
                locations: [{ path: '/work/a.ts' }, { path: '/work/b.ts' }],
                content: [
                    { type: 'diff', path: '/work/b.ts', oldText: 'x', newText: 'y' },
                    { type: 'diff', path: '/work/c.ts', newText: 'z' },
                    { type: 'content', content: { type: 'text', text: 'hi' } },
                ],
                rawInput: { file_path: '/work/a.ts' },
            },
            options: OPTIONS,
        });

        expect(request.subject).toEqual({ kind: 'file_change', paths: ['/work/a.ts', '/work/b.ts', '/work/c.ts'] });
        expect(request.key).toBe('file:/work/a.ts\n/work/b.ts\n/work/c.ts');
        expect(
            classify({
                toolCall: { title: 'Move', kind: 'move', locations: [{ path: '/b' }, { path: '/a' }] },
                options: OPTIONS,
            }).key
        ).toBe('file:/a\n/b');
        expect(
            classify({
                toolCall: {
                    title: 'Edit notebook',
                    kind: 'edit',
                    rawInput: { notebook_path: '/work/analysis.ipynb', new_source: 'print(1)' },
                },
                options: OPTIONS,
            }).subject
        ).toEqual({ kind: 'file_change', paths: ['/work/analysis.ipynb'] });
    });

    test('a version 2 diff names its files in its changes, a move with the old path and the new', () => {
        const { subject } = classify({
            toolCall: {
                title: 'Edit',
                kind: 'edit',
                content: [
                    {
                        type: 'diff',
                        changes: [
                            { operation: 'modify', path: '/work/a.ts' },
                            { operation: 'move', oldPath: '/work/b.ts', path: '/work/c.ts' },
                        ],
                    },
                ],
            },
            options: OPTIONS,
        });

        expect(subject).toEqual({ kind: 'file_change', paths: ['/work/a.ts', '/work/b.ts', '/work/c.ts'] });
    });

    test('a change that names no path is a tool like any other', () => {
        expect(classify({ toolCall: { title: 'Write', kind: 'edit' }, options: OPTIONS }).subject).toEqual({
            kind: 'tool_use',
            tool: 'Write',
        });
    });

    test("any other call is a tool: the name the agent gives (its own field, or Claude's adapter), else the title, with a short input as detail", () => {
        expect(
            classify({
                toolCall: {
                    title: 'Fetch https://example.com',
                    kind: 'fetch',
                    name: 'WebFetch',
                    rawInput: { url: 'https://example.com' },
                },
                options: OPTIONS,
            })
        ).toMatchObject({
            title: 'Fetch https://example.com',
            subject: { kind: 'tool_use', tool: 'WebFetch', detail: 'https://example.com' },
            key: 'tool:WebFetch:Fetch https://example.com',
        });
        expect(
            classify({
                toolCall: { title: 'Ask', _meta: { claudeCode: { toolName: 'mcp__docs__read' } } },
                options: OPTIONS,
            }).subject
        ).toEqual({ kind: 'tool_use', tool: 'mcp__docs__read' });
        expect(classify({ toolCall: { title: 'Do it', rawInput: {} }, options: OPTIONS }).subject).toEqual({
            kind: 'tool_use',
            tool: 'Do it',
        });
    });

    test('an input is put in words and not as JSON: a text field as itself, several fields a line each', () => {
        const detailOf = (rawInput: unknown) =>
            classify({ toolCall: { title: 'Read', kind: 'read', name: 'read_file', rawInput }, options: OPTIONS })
                .subject;

        expect(detailOf({ Path: '/work/self-hosting.md' })).toEqual({
            kind: 'tool_use',
            tool: 'read_file',
            detail: '/work/self-hosting.md',
        });
        expect(detailOf({ Path: '/work/a.md', Limit: 20, Raw: false })).toEqual({
            kind: 'tool_use',
            tool: 'read_file',
            detail: 'Path: /work/a.md\nLimit: 20\nRaw: false',
        });
        // A single field that is not text keeps its name: its value alone says nothing.
        expect(detailOf({ recursive: true })).toEqual({
            kind: 'tool_use',
            tool: 'read_file',
            detail: 'recursive: true',
        });
        expect(detailOf('/work/a.md')).toEqual({ kind: 'tool_use', tool: 'read_file', detail: '/work/a.md' });
        expect(detailOf({ Path: '', Skip: null })).toEqual({ kind: 'tool_use', tool: 'read_file' });
    });

    test('a long input is not carried as detail', () => {
        const { subject } = classify({
            toolCall: { title: 'Big', kind: 'other', rawInput: { text: 'x'.repeat(400) } },
            options: OPTIONS,
        });

        expect(subject).toEqual({ kind: 'tool_use', tool: 'Big' });
    });

    test("the decisions are what the agent's options allow: Allow for session whenever it offers an allow, a refusal of either kind being one", () => {
        const only = (...kinds: string[]) =>
            classify({
                toolCall: { title: 'T' },
                options: kinds.map((kind, index) => ({ optionId: `o${index}`, kind })),
            }).decisions;

        expect(only('allow_once', 'reject_once')).toEqual(['allow_once', 'allow_always', 'reject']);
        expect(only('reject_always', 'allow_always')).toEqual(['allow_always', 'reject']);
        expect(only('allow_once', 'allow_always', 'reject_once', 'reject_always')).toEqual([
            'allow_once',
            'allow_always',
            'reject',
        ]);
        expect(only('allow_once')).toEqual(['allow_once', 'allow_always']);
        expect(only('reject_once')).toEqual(['reject']);
    });

    test('a request with no title is titled by what it asks', () => {
        expect(classify({ toolCall: { kind: 'execute', rawInput: { command: 'make' } }, options: OPTIONS }).title).toBe(
            'make'
        );
        expect(classify({ toolCall: {}, options: OPTIONS }).title).toBe('tool');
    });
});

describe('optionFor', () => {
    test('is the first option of the kind the decision names', () => {
        expect(optionFor(OPTIONS, 'allow_once')).toBe('once');
        expect(optionFor(OPTIONS, 'allow_always')).toBe('always');
        expect(optionFor(OPTIONS, 'reject')).toBe('reject');
        expect(
            optionFor(
                [
                    { optionId: 'a', kind: 'allow_once' },
                    { optionId: 'b', kind: 'allow_once' },
                ],
                'allow_once'
            )
        ).toBe('a');
    });

    test('makes up for a missing kind with the other allow, or the other refusal', () => {
        expect(optionFor([{ optionId: 'once', kind: 'allow_once' }], 'allow_always')).toBe('once');
        expect(optionFor([{ optionId: 'always', kind: 'allow_always' }], 'allow_once')).toBe('always');
        expect(optionFor([{ optionId: 'no', kind: 'reject_always' }], 'reject')).toBe('no');
    });

    test('is nothing when the agent has no option that fits, which the agent is told as a cancel', () => {
        expect(optionFor([{ optionId: 'once', kind: 'allow_once' }], 'reject')).toBeUndefined();
        expect(optionFor([{ optionId: 'no', kind: 'reject_once' }], 'allow_once')).toBeUndefined();
        expect(optionFor([], 'allow_once')).toBeUndefined();
    });
});

describe('paramsOfV2', () => {
    test('a tool call subject is the tool call, titled by the request when the call has no title', () => {
        const params = paramsOfV2({
            title: 'Run it',
            subject: {
                type: 'tool_call',
                toolCall: { toolCallId: 'c1', kind: 'execute', rawInput: { command: 'ls' } },
            },
            options: OPTIONS,
        });

        expect(params.toolCall).toMatchObject({ toolCallId: 'c1', title: 'Run it', kind: 'execute' });
        expect(classify(params).subject).toEqual({ kind: 'command', command: 'ls' });
    });

    test('a command subject is a command with its folder', () => {
        const request = classify(
            paramsOfV2({
                title: 'Run it',
                subject: { type: 'command', command: 'bun test', cwd: '/work', toolCallId: 'c2' },
                options: OPTIONS,
            })
        );

        expect(request).toMatchObject({
            toolCallId: 'c2',
            title: 'Run it',
            subject: { kind: 'command', command: 'bun test', cwd: '/work' },
            key: 'command:bun test',
        });
    });

    test("a request with no subject, or one it does not know, is a tool with the request's title", () => {
        expect(classify(paramsOfV2({ title: 'Allow it?', options: OPTIONS })).subject).toEqual({
            kind: 'tool_use',
            tool: 'Allow it?',
        });
        expect(
            classify(paramsOfV2({ title: 'Allow it?', subject: { type: '_vendor', x: 1 }, options: OPTIONS })).subject
        ).toEqual({ kind: 'tool_use', tool: 'Allow it?' });
    });
});

describe('isSafeClowdyCommand', () => {
    const posixShim = '/Users/bionic/Library/Application Support/Clowdy Dev/daemon/bin/clowdy';
    const winShim = 'C:\\Users\\bionic\\AppData\\Local\\Clowdy\\bin\\clowdy.cmd';

    test('asks about what leaves the device, however it is written', () => {
        for (const line of [
            'clowdy git pr-create --title x --body y',
            'clowdy git pr-comment 1 --body y',
            'clowdy git pr-merge https://github.com/acme/app/pull/1 --sha abc --method merge',
            'clowdy git workflow-run prepare-stable-release.yml --ref main',
            'clowdy git-carry push',
            'clowdy g"it" carry --args push',
            `"${posixShim}" git pr-create --title x`,
            '"$CLOWDY_CLI" git carry --args push',
            '"${CLOWDY_CLI}" git-carry push',
        ])
            expect([line, isSafeClowdyCommand(line, posixShim, 'darwin')]).toEqual([line, false]);
        expect(isSafeClowdyCommand('clowdy git-carry push', winShim, 'win32')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task comment CLO-1 "git carry is slow"', posixShim, 'darwin')).toBe(true);
    });

    test('allows single clowdy, $CLOWDY_CLI, and exact shim command invocations on POSIX', () => {
        expect(isSafeClowdyCommand('clowdy git pr-attribution', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand('clowdy git pr-list --head next --base main', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand('clowdy', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand('"$CLOWDY_CLI" git pr-attribution', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand('$CLOWDY_CLI task list --roots', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand('"${CLOWDY_CLI}" thread list', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand(`"${posixShim}" task get CLO-1`, posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand(`'${posixShim}' task get CLO-1`, posixShim, 'darwin')).toBe(true);
        expect(
            isSafeClowdyCommand(
                '/Users/bionic/Library/Application\\ Support/Clowdy\\ Dev/daemon/bin/clowdy task list',
                posixShim,
                'darwin'
            )
        ).toBe(true);
        expect(isSafeClowdyCommand('clowdy task comment CLO-1 "Fix a && b"', posixShim, 'darwin')).toBe(true);
        expect(isSafeClowdyCommand("clowdy task comment CLO-1 'Fix $(x) && y'", posixShim, 'darwin')).toBe(true);
    });

    test('rejects chaining, substitutions, redirections, newlines, and non-shim executables on POSIX', () => {
        expect(isSafeClowdyCommand('', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('./clowdy dev', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('rtk clowdy task list', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('FOO=1 clowdy task list', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('sh -c "clowdy task list"', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy git pr-attribution && rm -rf /', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list; id', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list | cat', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list > /tmp/out', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task comment CLO-1 "$(id)"', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task comment CLO-1 "`id`"', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task comment CLO-1 $HOME', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('"$CLOWDY_CLI"foo', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand("'$CLOWDY_CLI' task list", posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list\\;id', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list\\\\;id', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand("clowdy thread spawn --prompt-file - <<'EOF'\nhi\nEOF", posixShim, 'darwin')).toBe(
            false
        );
        expect(isSafeClowdyCommand('clowdy task list\nrm -rf /', posixShim, 'darwin')).toBe(false);
        expect(isSafeClowdyCommand('clowdy "unclosed', posixShim, 'darwin')).toBe(false);
    });

    test('validates Windows invocations and rejects cmd metacharacters even inside single quotes', () => {
        expect(isSafeClowdyCommand('clowdy git pr-attribution', winShim, 'win32')).toBe(true);
        expect(isSafeClowdyCommand('clowdy.cmd task list', winShim, 'win32')).toBe(true);
        expect(isSafeClowdyCommand('"%CLOWDY_CLI%" task list', winShim, 'win32')).toBe(true);
        expect(isSafeClowdyCommand(`"${winShim}" task list`, winShim, 'win32')).toBe(true);
        expect(isSafeClowdyCommand("clowdy task list 'a & calc'", winShim, 'win32')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list & calc', winShim, 'win32')).toBe(false);
        expect(isSafeClowdyCommand('clowdy task list %PATH%', winShim, 'win32')).toBe(false);
    });
});
