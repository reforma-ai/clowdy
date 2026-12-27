import { describe, expect, it } from 'vitest';

import { classifyTool, describeTool, inputText, mcpArguments, pathForCheckout, relativeToolPath } from './toolView';

describe('waiting tools', () => {
    it('uses a clock for agent waits and blocking Claude task output', () => {
        expect(describeTool('Wait', { id: 'agent-1' }).icon).toBe('clock');
        expect(describeTool('wait_agent', { id: 'agent-1' }).icon).toBe('clock');
        expect(describeTool('TaskOutput', { task_id: 'task-1', block: true }).icon).toBe('clock');
        expect(describeTool('TaskOutput', { task_id: 'task-1', block: false }).icon).toBe('tool');
        expect(describeTool('mcp__server__wait', {}).icon).toBe('mcp');
    });
});

describe('Claude tool activity', () => {
    it('identifies tool discovery, skills and stopping a task', () => {
        expect(describeTool('ToolSearch', { query: 'select:TaskStop,WebSearch' })).toMatchObject({
            icon: 'search',
            target: 'TaskStop,WebSearch',
        });
        expect(describeTool('Skill', { skill: 'review' })).toMatchObject({ icon: 'skill', target: 'review' });
        expect(describeTool('TaskStop', { task_id: 'task-1' })).toMatchObject({ icon: 'stop', target: 'task-1' });
        expect(
            describeTool('NotebookEdit', { notebook_path: 'notebooks/analyze.ipynb', new_source: 'x = 1' })
        ).toMatchObject({ icon: 'edit', verb: 'Editing file', target: 'notebooks/analyze.ipynb', fileOperation: true });
        expect(describeTool('PowerShell', { command: 'Get-ChildItem', description: 'List files' })).toEqual({
            icon: 'terminal',
            verb: 'List files',
            target: 'Get-ChildItem',
        });
        expect(describeTool('ListMcpResourcesTool', { server: 'codegraph' })).toEqual({
            icon: 'mcp',
            verb: 'Listing resources',
            target: 'codegraph',
        });
        expect(describeTool('ReadMcpResourceTool', { server: 'codegraph', uri: 'file://index' })).toEqual({
            icon: 'mcp',
            verb: 'Reading resource',
            target: 'file://index',
        });
    });
});

describe('file paths in tool activity', () => {
    it('shortens only paths within the working directory, including Windows paths', () => {
        expect(relativeToolPath('/work/project/src/a.ts', '/work/project')).toBe('src/a.ts');
        expect(relativeToolPath('/work/project//src/a.ts', '/work/project/')).toBe('src/a.ts');
        expect(relativeToolPath('/work/project-old/a.ts', '/work/project')).toBe('/work/project-old/a.ts');
        expect(relativeToolPath('C:\\Work\\Project\\src\\a.ts', 'c:\\work\\project')).toBe('src/a.ts');
        expect(relativeToolPath('c:\\src\\a.ts', 'C:\\')).toBe('src/a.ts');
    });

    it('recognizes file operations in provider titles without treating a real command as a file read', () => {
        const title = { title: "Read file '/work/project/a.ts'" };
        expect(describeTool('Bash', title)).toMatchObject({ icon: 'read', target: '/work/project/a.ts' });
        expect(classifyTool('Bash', title)).toEqual({ activity: 'read', target: '/work/project/a.ts' });
        expect(describeTool('Bash', { ...title, command: 'cat a.ts' }).icon).toBe('terminal');
        expect(describeTool('StrReplace', { path: 'a.ts' })).toMatchObject({ icon: 'edit', fileOperation: true });
        expect(describeTool('Read', { title: 'Read b.ts' })).toMatchObject({ target: 'b.ts', fileOperation: true });
        expect(describeTool('apply_patch', { patch: 'patch contents' }).fileOperation).toBeUndefined();
    });
});

describe('pathForCheckout', () => {
    it.each([
        ['/work/app/src/a.ts', '/work/app', 'src/a.ts'],
        ['src/a.ts', '/work/app', 'src/a.ts'],
        ['/work/other/a.ts', '/work/app', '/work/other/a.ts'],
        ['/work/app/a\\b.ts', '/work/app', '/work/app/a\\b.ts'],
        ['C:\\work\\app\\src\\a.ts', 'C:\\work\\app', 'src/a.ts'],
        ['/work/app/a.ts', undefined, '/work/app/a.ts'],
    ])('asks about %s in %s as %s', (path, checkout, asked) => {
        expect(pathForCheckout(path, checkout)).toBe(asked);
    });
});

describe('describeTool', () => {
    it('reads a file by its path', () => {
        expect(describeTool('Read', { file_path: 'src/booking/form.tsx' })).toEqual({
            icon: 'read',
            verb: 'Reading file',
            target: 'src/booking/form.tsx',
            fileOperation: true,
        });
        expect(describeTool('read_file', { path: 'a.ts' }).target).toBe('a.ts');
    });

    it('shows only reported change counts after a completed edit', () => {
        expect(
            describeTool('Edit', { old_string: 'one', new_string: 'two' }, undefined, { state: 'done' }).diff
        ).toBeUndefined();
        expect(describeTool('Edit', {}, { added: 2, removed: 1 }, { state: 'done' }).diff).toEqual({
            added: 2,
            removed: 1,
        });
        expect(describeTool('Edit', {}, { added: 2, removed: 1 }, { state: 'running' }).diff).toBeUndefined();
        expect(describeTool('Edit', {}, { added: -2, removed: 1 }, { state: 'done' }).diff).toBeUndefined();
    });

    it('keeps command argument boundaries visible', () => {
        expect(describeTool('exec_command', { command: ['printf', '%s', 'two words'] }).target).toBe(
            '["printf","%s","two words"]'
        );
    });

    it('shows a command as its own chip, with no verb', () => {
        expect(describeTool('Bash', { command: 'bun run typecheck' })).toEqual({
            icon: 'terminal',
            verb: '',
            target: 'bun run typecheck',
        });
    });

    it('titles a command with what the agent says it does and keeps the command beside it', () => {
        expect(describeTool('Bash', { command: 'bun install', description: 'Install package dependencies' })).toEqual({
            icon: 'terminal',
            verb: 'Install package dependencies',
            target: 'bun install',
        });
        expect(describeTool('shell', { cmd: 'ls', description: 'List files' })).toMatchObject({
            verb: 'List files',
            target: 'ls',
        });
    });

    it('keeps one line of a description, and none when it is blank or only repeats the command', () => {
        expect(describeTool('Bash', { command: 'make', description: 'Build the app\nthen test it' }).verb).toBe(
            'Build the app'
        );
        expect(describeTool('Bash', { command: 'make', description: '   ' }).verb).toBe('');
        expect(describeTool('Bash', { command: 'make test', description: 'make test' }).verb).toBe('');
    });

    it('uses a title when a command has no useful description', () => {
        expect(describeTool('Bash', { title: 'List files in workflows' })).toEqual({
            icon: 'terminal',
            verb: 'List files in workflows',
            target: undefined,
        });
        expect(describeTool('Bash', { command: 'ls', title: 'List files\nMore details' }).verb).toBe('List files');
        expect(describeTool('Bash', { command: 'ls', title: 'ls' }).verb).toBe('');
        expect(describeTool('Bash', { command: 'ls', description: '  ', title: 'List files' }).verb).toBe('List files');
        expect(describeTool('Bash', { command: 'ls', description: 'Show files', title: 'List files' }).verb).toBe(
            'Show files'
        );
    });

    it('reads the step that makes a worktree as Preparing workspace while it runs and Prepared workspace once it is over', () => {
        const input = { path: '/work/api', branch: 'clowdy/ab12cd34', base: 'origin/main' };

        expect(describeTool('workspace', input, undefined, { state: 'running' })).toEqual({
            icon: 'workspace',
            verb: 'Preparing workspace',
            target: 'clowdy/ab12cd34',
            log: true,
        });
        expect(describeTool('workspace', input, 'Preparing worktree', { state: 'done' })).toMatchObject({
            verb: 'Prepared workspace',
            target: 'clowdy/ab12cd34',
        });
        // A view made with no word on the call's state reads as a call that is over.
        expect(describeTool('workspace', input).verb).toBe('Prepared workspace');
    });

    it('keeps the imperative for a workspace step that failed, since the card strikes it through with the reason, and has no chip when the input names no branch', () => {
        expect(
            describeTool('workspace', {}, undefined, { state: 'error', error: 'The branch is checked out elsewhere' })
        ).toEqual({ icon: 'workspace', verb: 'Prepare workspace', target: undefined, log: true });
    });

    it('searches by pattern and finds files by glob', () => {
        expect(describeTool('Grep', { pattern: 'BookingStep', path: 'src' })).toMatchObject({
            icon: 'search',
            verb: 'Searching',
            target: 'BookingStep',
        });
        expect(describeTool('Glob', { pattern: 'src/**/mail*' })).toMatchObject({
            icon: 'search',
            verb: 'Finding files',
            target: 'src/**/mail*',
        });
    });

    it('recognizes provider commands, web pages, file operations and skills', () => {
        expect(describeTool('exec_command', { cmd: 'pwd' })).toMatchObject({ icon: 'terminal', target: 'pwd' });
        expect(
            describeTool('run_command', {
                CommandLine: 'git status',
                WaitMsBeforeAsync: 5000,
                toolSummary: 'Git status check',
            })
        ).toEqual({
            icon: 'terminal',
            verb: 'Git status check',
            target: 'git status',
        });
        expect(describeTool('run_command', { CommandLine: 'pwd' })).toMatchObject({
            icon: 'terminal',
            verb: '',
            target: 'pwd',
        });
        expect(describeTool('read_file', { Path: 'src/a.ts', StartLine: 1, EndLine: 5 })).toEqual({
            icon: 'read',
            verb: 'Reading file',
            target: 'src/a.ts',
            fileOperation: true,
        });
        expect(describeTool('edit_file', { Path: 'src/a.ts' })).toMatchObject({
            icon: 'edit',
            verb: 'Editing file',
            target: 'src/a.ts',
            fileOperation: true,
        });
        expect(describeTool('search_web', { query: 'clowdy acp' })).toMatchObject({
            icon: 'search',
            verb: 'Searching',
            target: 'clowdy acp',
        });
        expect(describeTool('custom_action', { toolSummary: 'Check background queue', targetId: 'q-1' })).toEqual({
            icon: 'tool',
            verb: 'Check background queue',
            target: 'q-1',
            shownKeys: ['toolSummary', 'targetId'],
        });
        expect(classifyTool('read_file', { Path: 'a.ts' })).toEqual({ activity: 'read', target: 'a.ts' });
        expect(classifyTool('write_file', { Path: 'b.ts' })).toEqual({ activity: 'edit', target: 'b.ts' });
        expect(classifyTool('run_command', { CommandLine: 'ls' })).toEqual({ activity: 'command' });
        expect(classifyTool('search_web', { query: 'clowdy' })).toEqual({ activity: 'search' });
        expect(classifyTool('exec_command', {})).toEqual({ activity: 'command' });
        expect(describeTool('WebFetch', { url: 'https://example.com' })).toMatchObject({
            icon: 'web',
            target: 'https://example.com',
        });
        expect(describeTool('Delete', { path: 'old.ts' })).toMatchObject({ icon: 'file', target: 'old.ts' });
        expect(describeTool('Skill', { skill: 'review' })).toMatchObject({ icon: 'skill', target: 'review' });
        expect(describeTool('mcp__docs__read', {})).toEqual({
            icon: 'mcp',
            verb: 'Call',
            target: 'read',
        });
        expect(describeTool('mcp__codegraph__codegraph_explore', { query: 'describeTool' })).toEqual({
            icon: 'mcp',
            verb: 'Call',
            target: 'codegraph explore',
        });
        expect(classifyTool('mcp__codegraph__codegraph_explore', { query: 'describeTool' })).toEqual({
            activity: 'other',
        });
        expect(
            describeTool('Bash', {
                server: 'codegraph',
                tool: 'codegraph_explore',
                arguments: { query: 'RichInput', maxFiles: 6 },
            })
        ).toEqual({
            icon: 'mcp',
            verb: 'Call',
            target: 'codegraph explore',
            shownKeys: ['server', 'tool', 'ServerName', 'ToolName'],
        });
        expect(
            describeTool('call_mcp_tool', {
                ServerName: 'codegraph',
                ToolName: 'codegraph_explore',
                Arguments: { query: 'describeTool' },
            })
        ).toEqual({
            icon: 'mcp',
            verb: 'Call',
            target: 'codegraph explore',
            shownKeys: ['server', 'tool', 'ServerName', 'ToolName'],
        });
        expect(classifyTool('call_mcp_tool', { ServerName: 'codegraph', ToolName: 'codegraph_explore' })).toEqual({
            activity: 'other',
        });
        expect(classifyTool('Bash', { server: 'codegraph', tool: 'codegraph_explore' })).toEqual({
            activity: 'other',
        });
        expect(
            mcpArguments('Bash', {
                server: 'codegraph',
                tool: 'codegraph_explore',
                arguments: { query: 'RichInput', maxFiles: 6, empty: '' },
            })
        ).toEqual([
            ['query', 'RichInput'],
            ['maxFiles', 6],
        ]);
        expect(
            mcpArguments('call_mcp_tool', {
                ServerName: 'codegraph',
                ToolName: 'codegraph_explore',
                Arguments: { query: 'describeTool' },
            })
        ).toEqual([['query', 'describeTool']]);
        expect(mcpArguments('mcp__codegraph__codegraph_explore', { query: 'describeTool' })).toEqual([
            ['query', 'describeTool'],
        ]);
        expect(mcpArguments('Read', { file_path: 'a.ts' })).toBeUndefined();
    });

    it('keeps missing commands readable and does not claim failed edits changed lines', () => {
        expect(describeTool('exec_command', null)).toMatchObject({ icon: 'terminal', verb: 'Running command' });
        expect(
            describeTool('Edit', { old_string: 'a', new_string: 'b' }, undefined, { state: 'error' }).diff
        ).toBeUndefined();
    });

    it('names an unknown tool from its own name and shows its first short text argument', () => {
        expect(describeTool('create_task', { dependsOn: ['CAR-22'], title: 'Update the booking form' })).toEqual({
            icon: 'tool',
            verb: 'Create task',
            target: 'Update the booking form',
            shownKeys: ['title'],
        });
        expect(describeTool('spawnExecutor', 'not an object')).toEqual({
            icon: 'tool',
            verb: 'Spawn executor',
            target: undefined,
        });
    });

    it('does not show a very long argument as a chip', () => {
        expect(describeTool('note', { text: 'x'.repeat(200) }).target).toBeUndefined();
    });
});

describe('classifyTool', () => {
    it('tells reading, editing, searching, listing and commands apart, with the file or folder they work on', () => {
        expect(classifyTool('Read', { file_path: 'a.ts' })).toEqual({ activity: 'read', target: 'a.ts' });
        expect(classifyTool('Edit', { file_path: 'a.ts' })).toEqual({ activity: 'edit', target: 'a.ts' });
        expect(classifyTool('Write', { path: 'b.ts' })).toEqual({ activity: 'edit', target: 'b.ts' });
        expect(classifyTool('Delete', { path: 'c.ts' })).toEqual({ activity: 'edit', target: 'c.ts' });
        expect(classifyTool('Grep', { pattern: 'x' })).toEqual({ activity: 'search' });
        expect(classifyTool('Glob', { pattern: '*.ts' })).toEqual({ activity: 'search' });
        expect(classifyTool('WebFetch', { url: 'https://example.com' })).toEqual({ activity: 'search' });
        expect(classifyTool('Bash', { command: 'ls' })).toEqual({ activity: 'command' });
        expect(classifyTool('ls', { path: 'src' })).toEqual({ activity: 'list', target: 'src' });
    });

    it('takes a listing with no folder named for the working folder, and any other tool as other', () => {
        expect(classifyTool('list_dir', {})).toEqual({ activity: 'list', target: '.' });
        expect(classifyTool('create_task', { title: 'x' })).toEqual({ activity: 'other' });
        expect(classifyTool('Think', undefined)).toEqual({ activity: 'other' });
    });
});

describe('browser calls', () => {
    const icon = (operations?: string[]) => describeTool('browser', { title: 'Do it', operations }).icon;

    it('takes the title for the verb and shows no other key of the input', () => {
        expect(describeTool('browser', { title: 'Open the docs', url: 'https://example.com/' })).toMatchObject({
            verb: 'Open the docs',
            shownKeys: ['title', 'url', 'pageTitle', 'operations'],
        });
        expect(describeTool('browser', { code: 'await tab.goto(url)' }).verb).toBe('Using browser');
    });

    it('draws what the call did, the most telling operation first, and the globe when it is not said', () => {
        expect(icon()).toBe('web');
        expect(icon([])).toBe('web');
        expect(icon(['read'])).toBe('look');
        expect(icon(['scroll', 'read'])).toBe('scroll');
        expect(icon(['type', 'read'])).toBe('type');
        expect(icon(['click', 'scroll', 'read'])).toBe('click');
        expect(icon(['drag', 'click'])).toBe('drag');
        expect(icon(['navigate', 'click'])).toBe('web');
        expect(icon(['app'])).toBe('app');
        expect(icon(['wait'])).toBe('clock');
        expect(icon(['unknown'])).toBe('web');
    });
});

describe('inputText', () => {
    it('gives a text input as it is and nothing for an empty one', () => {
        expect(inputText('ls -la')).toBe('ls -la');
        expect(inputText('  ')).toBeUndefined();
        expect(inputText(undefined)).toBeUndefined();
        expect(inputText(null)).toBeUndefined();
    });

    it('gives the one string a record is left with as it is, not as escaped JSON', () => {
        expect(inputText({ title: 'Update', code: 'await tab.goto("x")' }, ['title'])).toBe('await tab.goto("x")');
        expect(inputText({ text: 'a "quoted" line\nnext' })).toBe('a "quoted" line\nnext');
    });

    it('leaves out the keys the header shows and the empty ones', () => {
        expect(inputText({ title: 'Update' }, ['title'])).toBeUndefined();
        expect(inputText({ title: 'Update', note: '', extra: null }, ['title'])).toBeUndefined();
        expect(inputText({ title: 'Update', priority: 2, labels: ['a'] }, ['title'])).toBe(
            JSON.stringify({ priority: 2, labels: ['a'] }, null, 2)
        );
    });
});

describe('describeTool for Computer Use calls', () => {
    it('uses the app icon and Computer Use fallback verb instead of the browser globe', () => {
        expect(describeTool('browser', { title: 'Calculate', surface: 'computer' })).toEqual({
            icon: 'app',
            verb: 'Calculate',
            shownKeys: ['title', 'url', 'pageTitle', 'operations', 'surface'],
        });
        expect(describeTool('browser', { surface: 'computer' })).toEqual({
            icon: 'app',
            verb: 'Using Computer Use',
            shownKeys: ['title', 'url', 'pageTitle', 'operations', 'surface'],
        });
    });
});
