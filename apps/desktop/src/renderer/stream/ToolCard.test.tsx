// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { StreamLinksContext } from './StreamLinks';
import { ToolCard } from './ToolCard';

import type { StreamItemBody } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = Extract<StreamItemBody, { kind: 'tool' }>;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    // Opening a call animates its height; with reduced motion asked for, it does not, which is all this environment can run.
    window.matchMedia = ((query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const call = (fields: Partial<Call> = {}): Call => ({
    kind: 'tool',
    toolCallId: 't1',
    name: 'Read',
    input: { file_path: 'src/form.tsx' },
    state: 'done',
    output: 'export {}',
    ...fields,
});
const draw = (fields?: Partial<Call>) => act(async () => root.render(<ToolCard call={call(fields)} />));
const header = () => container.querySelector<HTMLElement>('button')!;

describe('ToolCard', () => {
    it('shows a tool search without duplicating its input and keeps its results', async () => {
        await draw({
            name: 'ToolSearch',
            input: { query: 'select:TaskStop,WebSearch', max_results: 5 },
            output: 'Tool: TaskStop\nTool: WebSearch',
        });
        expect(header().textContent).toContain('TaskStop,WebSearch');
        await act(async () => header().click());
        expect(container.textContent).toContain('Tool: WebSearch');
        expect(container.textContent).not.toContain('max_results');
    });

    it('keeps skill arguments and output without repeating the input object', async () => {
        await draw({ name: 'Skill', input: { skill: 'review', args: 'check the diff' }, output: 'Skill launched' });
        await act(async () => header().click());
        expect(container.textContent).toContain('check the diff');
        expect(container.textContent).toContain('Skill launched');
        expect(container.textContent).not.toContain('"skill"');
    });

    it('shows the stopped task id and retains its result', async () => {
        await draw({ name: 'TaskStop', input: { task_id: 'task-1' }, output: 'Task stopped' });
        expect(header().textContent).toContain('task-1');
        await act(async () => header().click());
        expect(container.textContent).toContain('Task stopped');
        expect(container.textContent).not.toContain('"task_id"');
    });
    it('shows what the call does and the file it works on', async () => {
        await draw();

        expect(container.textContent).toContain('Reading file');
        expect(container.textContent).toContain('src/form.tsx');
        expect(container.querySelector('button')).toBeNull();
        expect(container.textContent).not.toContain('export {}');
    });

    it('shows an ACP file title relative to its chat directory without a disclosure', async () => {
        await act(async () =>
            root.render(
                <StreamLinksContext value={{ cwd: '/work/project' }}>
                    <ToolCard call={call({ name: 'Bash', input: { title: "Read file '/work/project/src/a.ts'" } })} />
                </StreamLinksContext>
            )
        );
        expect(container.querySelector('code')?.textContent).toBe('src/a.ts');
        expect(container.querySelector('button')).toBeNull();
        expect(container.textContent).not.toContain('export {}');
    });

    it('keeps a file call without a path closed and exposes a failed call to keyboard focus', async () => {
        await draw({ name: 'Read', input: { title: 'Read' }, state: 'running' });
        expect(container.querySelector('button')).toBeNull();
        await draw({ state: 'error', error: 'No such file' });
        const trigger = container.querySelector<HTMLElement>('[tabindex="0"]');
        expect(trigger?.textContent).toContain('Reading file');
        expect(container.querySelector('button')).toBeNull();
    });

    it('shows only the description in the header and keeps the command in the details', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'bun install', description: 'Install package dependencies' },
            output: 'done',
        });

        expect(header().textContent).toContain('Install package dependencies');
        expect(header().querySelector('code')).toBeNull();
        await act(async () => header().click());
        expect(container.querySelector('pre')?.textContent).toBe('$ bun install\n\ndone');
    });

    it('shows the command in the header when the description is missing or blank', async () => {
        for (const description of [undefined, '   ']) {
            await draw({ name: 'Bash', input: { command: 'bun install', description } });
            expect(header().querySelector('code')?.textContent).toBe('bun install');
        }
    });

    it('shows running and failure states for a command without a description', async () => {
        await draw({ name: 'exec_command', input: { cmd: 'pwd' }, state: 'running', output: undefined });
        expect(header().innerHTML).toMatch(/shimmer/i);
        expect(header().querySelector('code')?.textContent).toBe('pwd');

        await draw({ name: 'exec_command', input: { cmd: 'pwd' }, state: 'error', output: undefined, error: 'failed' });
        expect(header().innerHTML).not.toContain('line-through');
        await act(async () => header().click());
        expect(container.textContent).toContain('failed');
    });

    it('shows the command and output together without duplicating input', async () => {
        await draw({ name: 'Bash', input: { command: 'cat file' } });

        expect(container.textContent).not.toContain('export {}');

        await act(async () => header().click());

        expect(container.querySelector('pre')?.textContent).toBe('$ cat file\n\nexport {}');
        expect(container.textContent).not.toContain('Input');
        expect(container.textContent).not.toContain('Output');
    });

    it('keeps an argument vector readable without joining its arguments', async () => {
        await draw({ name: 'exec_command', input: { command: ['printf', '%s', 'two words'] }, output: 'two words' });
        await act(async () => header().click());
        expect(container.querySelector('pre')?.textContent).toBe('$ ["printf","%s","two words"]\n\ntwo words');
    });

    it('retains unknown command input if the command was not supplied', async () => {
        await draw({ name: 'Bash', input: { title: 'Run an unknown command' }, output: 'done' });
        await act(async () => header().click());
        expect(container.textContent).toContain('Run an unknown command');
        expect(container.textContent).toContain('done');
    });

    it('shows the error once a failed call is opened', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'cat file' },
            state: 'error',
            output: undefined,
            error: 'No such file',
        });

        expect(header().innerHTML).not.toContain('line-through');

        await act(async () => header().click());

        expect(container.textContent).toContain('No such file');
    });

    it('retains a distinct error alongside output without repeating the same error', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'cat file' },
            state: 'error',
            output: 'Partial output',
            error: 'Permission denied',
        });
        await act(async () => header().click());
        expect(container.querySelector('pre')?.textContent).toBe('$ cat file\n\nPartial output\n\nPermission denied');
        await draw({
            name: 'Bash',
            input: { command: 'cat file' },
            state: 'error',
            output: 'Permission denied',
            error: 'Permission denied',
        });
        expect(container.querySelector('pre')?.textContent).toBe('$ cat file\n\nPermission denied');
    });

    it('shimmers the title while the call runs', async () => {
        await draw({ name: 'Bash', input: { command: 'cat file' }, state: 'running', output: undefined });

        expect(header().innerHTML).toMatch(/shimmer/i);
    });

    describe("the step that makes the chat's worktree", () => {
        const step = (fields: Partial<Call> = {}): Partial<Call> => ({
            name: 'workspace',
            input: { path: '/work/api', branch: 'clowdy/ab12cd34', base: 'origin/main' },
            output: "Fetching origin/main\nPreparing worktree (new branch 'clowdy/ab12cd34')",
            ...fields,
        });

        it('is Preparing workspace while it runs, with the branch as its chip, and Prepared workspace when it is over', async () => {
            await draw(step({ state: 'running', output: undefined }));

            expect(header().textContent).toContain('Preparing workspace');
            expect(header().querySelector('code')?.textContent).toBe('clowdy/ab12cd34');
            expect(header().innerHTML).toMatch(/shimmer/i);

            await draw(step());

            expect(header().textContent).toContain('Prepared workspace');
            expect(header().innerHTML).not.toMatch(/shimmer/i);
        });

        it('folds its log under it, with no input to show', async () => {
            await draw(step());

            expect(container.textContent).not.toContain('Fetching origin/main');

            await act(async () => header().click());

            expect(container.textContent).toContain('Log');
            expect(container.textContent).toContain('Fetching origin/main');
            expect(container.textContent).toContain('Preparing worktree');
            expect(container.textContent).not.toContain('Input');
            expect(container.textContent).not.toContain('Output');
        });

        it('shows the reason it failed in full once opened', async () => {
            await draw(
                step({ state: 'error', error: "'clowdy/ab12cd34' is already used by worktree at '/work/other'" })
            );

            expect(header().textContent).toContain('Prepare workspace');
            expect(header().innerHTML).not.toContain('line-through');

            await act(async () => header().click());

            expect(container.textContent).toContain('Error');
            expect(container.textContent).toContain('is already used by worktree');
        });
    });
});
