import { getLocale, setLocale } from '@clowdy/i18n';
import { STOPPED_TOOL } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { clowdyGroupOf, gitGroupIcon, summarizeTools, toolGroupIcon } from './toolGroups';

import type { StreamItemBody } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

let id = 0;
const call = (name: string, input: unknown = {}, rest: Partial<ToolBody> = {}): ToolBody => ({
    kind: 'tool',
    toolCallId: `t-${++id}`,
    name,
    input,
    state: 'done',
    ...rest,
});
const run = (command = 'ls') => call('Bash', { command });
const read = (path: string) => call('Read', { file_path: path });
const clowdy = (command: string) => call('Bash', { command: `clowdy ${command}` });

describe('tool group icon', () => {
    it('uses the terminal icon for commands from different agents', () => {
        expect(toolGroupIcon([run(), call('exec_command', { command: 'pwd' })])).toBe('terminal');
    });

    it('uses the file icon for a group of file reads', () => {
        expect(toolGroupIcon([read('a'), read('b')])).toBe('file');
    });

    it('uses the general icon for mixed work, including a running call', () => {
        expect(toolGroupIcon([run(), call('Read', { path: 'a' }, { state: 'running' })])).toBe('tool');
    });

    it('keeps the globe for browser calls whatever each of them did', () => {
        const click = call('browser', { title: 'Click', operations: ['click'] });
        const look = call('browser', { title: 'Look', operations: ['read'] });

        expect(toolGroupIcon([click, look])).toBe('web');
        expect(toolGroupIcon([click])).toBe('web');
    });

    it('uses the app icon for pure Computer Use calls', () => {
        const failed = call('browser', { title: 'Calc', surface: 'computer' }, { state: 'error' });
        const clicked = call('browser', { title: 'Calc', surface: 'computer', operations: ['click'] });

        expect(toolGroupIcon([failed])).toBe('app');
        expect(toolGroupIcon([failed, clicked])).toBe('app');
    });

    it("gives Clowdy's own commands the icon of their group, and the general one when they mix with real commands or groups", () => {
        const tell = clowdy('thread tell abc "Go on"');
        const spawn = clowdy('thread spawn --title "Check"');
        const update = clowdy('task update CLO-1 --status Done');

        expect(clowdyGroupOf([tell, spawn])).toBe('thread');
        expect(clowdyGroupOf([tell, update])).toBeUndefined();
        expect(clowdyGroupOf([tell, run()])).toBeUndefined();
        expect(clowdyGroupOf([run(), run()])).toBeUndefined();
        expect(toolGroupIcon([tell, run()])).toBe('tool');
        expect(toolGroupIcon([tell, update])).toBe('tool');
        expect(toolGroupIcon([run(), run('pwd')])).toBe('terminal');
    });

    it('distinguishes different tools that share a generic MCP icon', () => {
        expect(toolGroupIcon([call('mcp__one__read'), call('mcp__one__write')])).toBe('tool');
        expect(toolGroupIcon([call('mcp__one__read'), call('mcp__one__read')])).toBe('mcp');
    });

    it('gives Git command runs their shared icon or VCS icon, and falls back when mixed with other commands', () => {
        const diff1 = call('Bash', { command: 'git diff a.ts' });
        const diff2 = call('Bash', { command: 'rtk git diff b.ts' });
        const status = call('Bash', { command: 'git status' });

        expect(gitGroupIcon([diff1, diff2])).toBe('diff');
        expect(gitGroupIcon([status, diff1])).toBe('status');
        expect(gitGroupIcon([status, run()])).toBeUndefined();
        expect(gitGroupIcon([status, clowdy('task list')])).toBeUndefined();
        expect(gitGroupIcon([status, read('a.ts')])).toBeUndefined();
        expect(summarizeTools([status, diff1])).toBe('Ran 2 commands');
    });
});

describe('summarizeTools', () => {
    it('keeps Clowdy operations grouped when the locale changes and uses Russian task plurals', () => {
        const previous = getLocale();
        const create = Array.from({ length: 3 }, () => clowdy('task create --title Example'));
        const update = [clowdy('task update CLO-1 --title Example')];
        const calls = [...create, ...update];

        try {
            setLocale('es');
            expect(summarizeTools(calls)).toBe('Creó 3 tareas, actualizó 1 tarea');
            setLocale('ru');
            expect(summarizeTools(calls)).toBe('Создал 3 задачи, обновил 1 задачу');
            expect(clowdyGroupOf(calls)).toBe('task');
        } finally {
            setLocale(previous);
        }
    });

    it('counts the commands a run ran', () => {
        expect(summarizeTools([run('pwd')])).toBe('Ran 1 command');
        expect(summarizeTools(Array.from({ length: 18 }, () => run()))).toBe('Ran 18 commands');
    });

    it('counts the distinct files read, and the searches and folders, as exploring', () => {
        expect(
            summarizeTools([
                read('a.ts'),
                read('b.ts'),
                read('a.ts'),
                call('Grep', { pattern: 'x' }),
                call('Glob', { pattern: '*' }),
                call('ls', { path: 'src' }),
                call('ls', { path: 'src' }),
            ])
        ).toBe('Explored 2 files, 1 folder, 2 searches');
    });

    it('counts a read with no path for itself', () => {
        expect(summarizeTools([call('Read'), call('Read')])).toBe('Explored 2 files');
    });

    it('takes every listing with no folder named for the working folder', () => {
        expect(summarizeTools([call('ls'), call('list_dir', {}), call('ls', { path: '.' })])).toBe('Explored 1 folder');
    });

    it('keeps the files read and the files edited apart, since each is its own clause', () => {
        expect(summarizeTools([read('a.ts'), call('Edit', { file_path: 'a.ts' })])).toBe(
            'Explored 1 file, edited 1 file'
        );
    });

    it('counts the distinct files edited, whether edited, written or deleted', () => {
        expect(
            summarizeTools([
                call('Edit', { file_path: 'a.ts' }),
                call('Edit', { file_path: 'a.ts' }),
                call('Write', { file_path: 'b.ts' }),
                call('Delete', { path: 'c.ts' }),
            ])
        ).toBe('Edited 3 files');
    });

    it('names a kind of work once, in the order the calls first did it', () => {
        expect(summarizeTools([run(), read('a.ts'), run(), call('Edit', { file_path: 'a.ts' }), read('b.ts')])).toBe(
            'Ran 2 commands, explored 2 files, edited 1 file'
        );
        expect(summarizeTools([read('a.ts'), run(), call('Grep', { pattern: 'x' })])).toBe(
            'Explored 1 file, 1 search, ran 1 command'
        );
    });

    it("tells Clowdy's own commands by what they did to threads, tasks and chats, and not as commands that were run", () => {
        expect(summarizeTools([clowdy('thread tell abc "Go on"')])).toBe('Messaged 1 thread');
        expect(
            summarizeTools([
                clowdy('memory read prefers-focused-tests'),
                clowdy('memory write prefers-focused-tests --description "Run the focused test"'),
                clowdy('memory write payments-freeze --type project --description "Freeze" --body-file -'),
            ])
        ).toBe('Read 1 memory note, saved 2 memory notes');
        expect(summarizeTools([clowdy('memory list')])).toBe('Used memory 1 time');
        expect(
            summarizeTools([
                clowdy('thread spawn --title "Check"'),
                clowdy('thread spawn --title "Review"'),
                clowdy('thread tell abc "Go on"'),
                run(),
            ])
        ).toBe('Started 2 threads, messaged 1 thread, ran 1 command');
        expect(
            summarizeTools([
                clowdy('task update CLO-1 --status Done'),
                clowdy('task comment CLO-1 "Checked"'),
                clowdy('task location-add CLO-1 --path /tmp'),
                clowdy('task get CLO-2'),
                clowdy('chat read c-1'),
                clowdy('workflow run script.js'),
            ])
        ).toBe('Updated 2 tasks, commented on 1 task, read 1 task, read 1 chat, ran 1 workflow');
        expect(summarizeTools([clowdy('board post "Working"'), run(), clowdy('git pr-attribution')])).toBe(
            'Used Clowdy, ran 1 command'
        );
    });

    it('tells what the browser calls did, in the order they first did it, and counts what they did more than once', () => {
        const browser = (...operations: string[]) => call('browser', { title: 'Step', operations });

        expect(summarizeTools([browser('click', 'read')])).toBe('Clicked');
        expect(
            summarizeTools([
                browser('click', 'read'),
                browser('scroll'),
                browser('click', 'type', 'read'),
                browser('drag', 'read'),
                browser('click'),
            ])
        ).toBe('Clicked 3 times, scrolled, typed, dragged');
        expect(summarizeTools([browser('navigate', 'read'), browser('read'), browser('wait')])).toBe(
            'Opened a page, looked at the page, waited'
        );
        expect(summarizeTools([run(), browser('click'), read('a.ts')])).toBe('Ran 1 command, clicked, explored 1 file');
        expect(toolGroupIcon([run(), browser('click')])).toBe('tool');
    });

    it('says the browser calls that do not say what they did, or what is not known of, as used the browser', () => {
        const unnamed = call('browser', { title: 'Step' });

        expect(summarizeTools([unnamed, unnamed])).toBe('Used the browser');
        expect(summarizeTools([unnamed, call('browser', { operations: ['teleport'] }), run()])).toBe(
            'Used the browser, ran 1 command'
        );
        expect(summarizeTools([call('browser', { operations: ['click'] }, { state: 'running' })])).toBe(
            'Used the browser'
        );
    });

    it('counts the looks at images as images viewed', () => {
        const look = call('view_image', { path: '/tmp/a.png' });

        expect(summarizeTools([call('Edit', { file_path: 'a.ts' }), run(), look])).toBe(
            'Edited 1 file, ran 1 command, viewed 1 image'
        );
        expect(
            summarizeTools([
                call('read_file', { Path: 'a.ts' }),
                call('read_file', { Path: 'a.ts' }),
                call(
                    'run_command',
                    { CommandLine: 'clowdy thread spawn --title Investigate' },
                    { output: '{"threadId":"child","title":"Investigate","state":"working"}' }
                ),
            ])
        ).toBe('Explored 1 file, started 1 thread');
        expect(summarizeTools([run(), look, call('view_image', { path: '/tmp/b.png' })])).toBe(
            'Ran 1 command, viewed 2 images'
        );
        expect(toolGroupIcon([run(), look])).toBe('tool');
    });

    it('summarizes native Computer Use calls and clowdy computer commands without calling them the browser', () => {
        const failedApp = call(
            'browser',
            { title: 'Calculate 42 * 7', code: 'await calc.click(1)', surface: 'computer' },
            { state: 'error', error: 'Computer action failed' }
        );
        const readApp = call('browser', { title: 'Read Finder', surface: 'computer', operations: ['read'] });
        const runningApp = call('browser', { title: 'Pending', surface: 'computer' }, { state: 'running' });

        expect(summarizeTools([failedApp])).toBe('Used an app');
        expect(summarizeTools([readApp])).toBe('Used an app');
        expect(summarizeTools([runningApp])).toBe('Used an app');
        expect(summarizeTools([clowdy('computer js --title Calc --code 1')])).toBe('Used Computer Use');
        expect(summarizeTools([clowdy('computer cleanup --path /tmp/a.png')])).toBe('Cleaned up 1 screenshot');
    });

    it('says the other tools it cannot tell apart as used', () => {
        expect(summarizeTools([call('create_task'), call('task_list'), run()])).toBe('Used 2 tools, ran 1 command');
    });

    it('counts only finished calls, even when the same kind of work is still running', () => {
        expect(
            summarizeTools([run(), run(), call('Bash', { command: 'bun test' }, { state: 'running' }), read('a.ts')])
        ).toBe('Ran 2 commands, explored 1 file');
        expect(summarizeTools([read('a.ts'), call('Read', { file_path: 'b.ts' }, { state: 'running' }), run()])).toBe(
            'Explored 1 file, ran 1 command'
        );
    });

    it('uses a generic heading until the first call finishes', () => {
        expect(
            summarizeTools([
                call('Edit', { file_path: 'a.ts' }, { state: 'running' }),
                call('create_task', {}, { state: 'running' }),
            ])
        ).toBe('Tools');
    });

    it('counts failed and stopped commands without a failure count', () => {
        expect(
            summarizeTools([
                run(),
                call('Bash', { command: 'false' }, { state: 'error', error: 'exit 1' }),
                call('Bash', { command: 'sleep 9' }, { state: 'error', error: STOPPED_TOOL }),
            ])
        ).toBe('Ran 3 commands');
    });

    it('counts failed tools by activity without a failure count', () => {
        expect(
            summarizeTools([
                call('Read', { file_path: 'a.ts' }, { state: 'error', error: 'missing' }),
                call('create_task', {}, { state: 'error' }),
                run(),
            ])
        ).toBe('Explored 1 file, used 1 tool, ran 1 command');
    });

    it('does not call a stopped call failed, even when every call was stopped', () => {
        expect(
            summarizeTools([
                call('Bash', { command: 'a' }, { state: 'error', error: STOPPED_TOOL }),
                call('Bash', { command: 'b' }, { state: 'error', error: STOPPED_TOOL }),
            ])
        ).toBe('Ran 2 commands');
    });
});
