// @vitest-environment happy-dom
import {
    Brain,
    Diff,
    Edit,
    Folder,
    Gallery,
    Message,
    Read,
    Robot2,
    RobotMessage,
    Search,
    Terminal,
    Tool,
} from '@clowdy/icons/14';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { groupIcons, ToolGroup } from './ToolGroup';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let seq = 0;
const makeItem = (body: StreamItemBody): StreamItem => ({
    id: `item-${++seq}`,
    runId: 'run-1',
    seq,
    at: seq,
    body,
});

const toolItem = (name: string, input: unknown = {}): StreamItem =>
    makeItem({
        kind: 'tool',
        toolCallId: `tc-${seq + 1}`,
        name,
        input,
        state: 'done',
    });

const thoughtItem = (text = 'Thinking'): StreamItem =>
    makeItem({
        kind: 'reasoning',
        done: true,
        durationMs: 1000,
        text,
    });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('groupIcons', () => {
    it('deduplicates icons in order of first appearance and includes thoughts and image views', () => {
        const items = [
            thoughtItem('First thought'),
            toolItem('Bash', { command: 'gh pr create' }),
            toolItem('Bash', { command: 'clowdy chat pr-link https://example.com' }),
            toolItem('Bash', { command: 'git status && git diff' }),
            thoughtItem('Second thought'),
            toolItem('view_image', { path: '/tmp/shot.png' }),
            toolItem('schedule', { Prompt: 'Check' }),
        ];

        expect(groupIcons(items)).toEqual({
            icons: [Brain, Terminal, Message, Gallery, Tool],
            overflow: false,
        });
    });

    it('uses row-level shell and git icons and keeps a single icon when uniform', () => {
        const reads = [toolItem('Read', { file_path: 'a.ts' }), toolItem('Bash', { command: 'cat b.ts' })];

        expect(groupIcons(reads)).toEqual({
            icons: [Read],
            overflow: false,
        });
    });

    it('caps at the first 5 distinct icons and flags overflow when more kinds exist', () => {
        const items = [
            thoughtItem(),
            toolItem('Bash', { command: 'ls src' }),
            toolItem('Bash', { command: 'rg foo src' }),
            toolItem('Read', { file_path: 'a.ts' }),
            toolItem('Edit', { file_path: 'a.ts' }),
            toolItem('Bash', { command: 'git diff' }),
            toolItem('schedule', {}),
        ];

        expect(groupIcons(items)).toEqual({
            icons: [Brain, Folder, Search, Read, Edit],
            overflow: true,
        });
        expect(groupIcons(items).icons).not.toContain(Diff);
    });

    it('keeps exactly 5 distinct icons without overflow and resolves image-path Read calls to Gallery', () => {
        const items = [
            thoughtItem(),
            toolItem('Bash', { command: 'ls src' }),
            toolItem('Bash', { command: 'rg foo src' }),
            toolItem('Read', { file_path: 'a.ts' }),
            toolItem('Read', { file_path: '/tmp/shot.png' }),
        ];

        expect(groupIcons(items)).toEqual({
            icons: [Brain, Folder, Search, Read, Gallery],
            overflow: false,
        });
    });
    it('uses Robot2 for native sub-agents (including linked child calls) and RobotMessage for thread notices', () => {
        const linked = toolItem('Task: check', {});
        const notice = makeItem({
            kind: 'user',
            text: '',
            from: { kind: 'threadNotice', threads: [{ chatId: 'c-1', title: 'Helper', outcome: 'finished' }] },
        });
        const items = [toolItem('Agent', { description: 'Audit' }), linked, notice];

        expect(
            groupIcons(items, new Set([`${linked.runId}:${linked.body.kind === 'tool' ? linked.body.toolCallId : ''}`]))
        ).toEqual({
            icons: [Robot2, RobotMessage],
            overflow: false,
        });
    });
});

describe('ToolGroup icon rendering', () => {
    it('renders a single icon directly without a multi-icon container when all items share one icon', async () => {
        const items = [toolItem('Bash', { command: 'echo 1' }), toolItem('Bash', { command: 'echo 2' })];

        await act(async () => root.render(<ToolGroup items={items} />));

        const trigger = container.querySelector('button[aria-expanded]')!;
        const leading = trigger.querySelector('[aria-hidden]');

        expect(leading?.tagName.toLowerCase()).toBe('svg');
        expect(trigger.querySelector('[data-overflow]')).toBeNull();
    });

    it('renders up to 5 deduped icons and marks overflow when more than 5 distinct icons are present', async () => {
        const items = [
            thoughtItem(),
            toolItem('Bash', { command: 'ls src' }),
            toolItem('Bash', { command: 'rg foo src' }),
            toolItem('Read', { file_path: 'a.ts' }),
            toolItem('Edit', { file_path: 'a.ts' }),
            toolItem('Bash', { command: 'git diff' }),
        ];

        await act(async () => root.render(<ToolGroup items={items} />));

        const strip = container.querySelector('button[aria-expanded] span[aria-hidden]')!;
        expect(strip.querySelectorAll('svg')).toHaveLength(5);
        expect(strip.hasAttribute('data-overflow')).toBe(true);
    });

    it('does not mark overflow when 5 or fewer distinct icons are present', async () => {
        const items = [
            thoughtItem(),
            toolItem('Bash', { command: 'gh pr create' }),
            toolItem('Bash', { command: 'clowdy chat pr-link https://example.com' }),
            toolItem('schedule', {}),
        ];

        await act(async () => root.render(<ToolGroup items={items} />));

        const strip = container.querySelector('button[aria-expanded] span[aria-hidden]')!;
        expect(strip.querySelectorAll('svg')).toHaveLength(4);
        expect(strip.hasAttribute('data-overflow')).toBe(false);
    });

    it('previews a running parent tool ahead of a running sub-agent, and falls back to the running sub-agent description', async () => {
        const runningSubagent = makeItem({
            kind: 'tool',
            toolCallId: 'tc-sub',
            name: 'Agent',
            input: { description: 'Browser inventory', subagent_type: 'Explore' },
            state: 'running',
        });
        const runningCommand = makeItem({
            kind: 'tool',
            toolCallId: 'tc-cmd',
            name: 'Bash',
            input: { command: 'bun test' },
            state: 'running',
        });

        await act(async () => root.render(<ToolGroup items={[runningSubagent, runningCommand]} live active />));
        expect(container.querySelector('[role="status"]')?.textContent).toContain('Running tests');

        await act(async () =>
            root.render(
                <ToolGroup
                    items={[
                        runningSubagent,
                        makeItem({
                            kind: 'tool',
                            toolCallId: 'tc-read',
                            name: 'Read',
                            input: { file_path: 'a.ts' },
                            state: 'done',
                        }),
                    ]}
                    live
                    active
                />
            )
        );
        expect(container.querySelector('[role="status"]')?.textContent).toContain('Browser inventory');
    });
});
