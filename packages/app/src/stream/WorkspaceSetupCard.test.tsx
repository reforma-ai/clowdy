// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { STOPPED_TOOL } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type FixtureSetupScript, fixtureSetup } from '../daemon/fixtureData';
import { streamBlocks } from './turns';
import { type WorkspaceSetupCall, WorkspaceSetupCard } from './WorkspaceSetupCard';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    // Opening the line animates its height; with reduced motion asked for, it does not.
    window.matchMedia = ((query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const REASON = 'The worktree init command failed: bun is not installed or not on the PATH';
const callOf = (script: FixtureSetupScript, fields: Partial<WorkspaceSetupCall> = {}): WorkspaceSetupCall => ({
    kind: 'tool',
    toolCallId: 'workspace:w1',
    name: 'workspace',
    input: { path: '/work/api', branch: 'clowdy/ab12cd34', base: 'origin/main' },
    state: script === 'running' ? 'running' : script === 'done' || script === 'skipped' ? 'done' : 'error',
    output: 'Fetching origin/main\nsh: 1: bun: not found',
    setup: fixtureSetup(script, 1_000_000),
    ...fields,
});
const draw = (call: WorkspaceSetupCall, active = false) =>
    act(async () =>
        root.render(<WorkspaceSetupCard call={call} active={active} actions={<button type="button">Act</button>} />)
    );
const rows = () => [...container.querySelectorAll('li')];
const button = (text: string) => [...container.querySelectorAll('button')].find(each => each.textContent === text);

describe('WorkspaceSetupCard', () => {
    it('lists what is done, what runs and what is to come', async () => {
        await draw(callOf('running'), true);

        expect(container.textContent).toContain(m.desktop_worktree_step_preparing());
        expect(rows().map(row => row.dataset.state)).toEqual(['done', 'done', 'done', 'running', 'pending']);
        expect(rows()[0].textContent).toBe('Fetched main2s');
        expect(rows()[2].textContent).toBe('Copied files<1s');
        expect(rows()[4].textContent).toBe('bun run build');

        // Header holds the title, branch name, and Show log toggle on one row without adding a footer row.
        const head = container.querySelector('[role="group"] > div')!;
        expect(head.textContent).toBe(
            `${m.desktop_worktree_step_preparing()}clowdy/ab12cd34${m.desktop_worktree_step_show_log()}`
        );
        await act(async () => button(m.desktop_worktree_step_show_log())!.click());
        expect(container.querySelector('pre')?.textContent).toContain('Fetching origin/main');
        expect(head.textContent).toBe(
            `${m.desktop_worktree_step_preparing()}clowdy/ab12cd34${m.desktop_worktree_step_hide_log()}`
        );
    });

    it('has the reason under the command that failed, the actions, and the log when asked', async () => {
        await draw(callOf('failed', { error: REASON }));

        expect(container.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(
            m.desktop_worktree_step_failed()
        );
        expect(rows()[3].textContent).toContain(`bun install${REASON}`);
        expect(container.textContent?.split(REASON)).toHaveLength(2);
        expect(button('Act')).toBeDefined();
        expect(container.querySelector('pre')).toBeNull();

        await act(async () => button('Show log')!.click());
        expect(container.querySelector('pre')?.textContent).toContain('sh: 1: bun: not found');
        expect(button('Hide log')).toBeDefined();
    });

    it('says a failure that no step had under the steps', async () => {
        const setup = { steps: [{ id: 'worktree', kind: 'worktree', state: 'pending' } as const] };

        await draw(callOf('failed', { setup, error: 'The folder /work no longer exists' }));
        expect(container.textContent).toContain('The folder /work no longer exists');
    });

    it('is stopped, not failed, after a Stop or a run that is gone', async () => {
        const { steps } = fixtureSetup('failed', 0);
        const stopped = steps.map(step => (step.state === 'error' ? { ...step, error: STOPPED_TOOL } : step));

        await draw(callOf('failed', { error: STOPPED_TOOL, setup: { steps: stopped } }));
        expect(container.textContent).toContain(m.desktop_worktree_step_stopped());
        expect(container.textContent).not.toContain(STOPPED_TOOL);

        await draw(callOf('running'));
        expect(container.textContent).toContain(m.desktop_worktree_step_stopped());
        expect(rows().some(row => row.dataset.state === 'running')).toBe(false);
    });

    it('stays a collapsible card once ready, hiding the log behind Show log until asked', async () => {
        await draw(callOf('done'));

        const card = container.querySelector('[role="group"][data-state="done"]')!;
        const header = container.querySelector('button')!;

        expect(card.getAttribute('aria-label')).toBe(m.desktop_worktree_step_prepared());
        expect(header.textContent).toBe(`${m.desktop_worktree_step_prepared()}clowdy/ab12cd341m 14s`);
        expect(rows()).toHaveLength(0);
        expect(container.querySelector('pre')).toBeNull();

        await act(async () => header.click());
        expect(rows()).toHaveLength(5);
        expect(button('Act')).toBeUndefined();
        expect(container.querySelector('pre')).toBeNull();
        expect(button(m.desktop_worktree_step_show_log())).toBeDefined();

        await act(async () => button(m.desktop_worktree_step_show_log())!.click());
        expect(container.querySelector('pre')?.textContent).toContain('Fetching origin/main');
        expect(button(m.desktop_worktree_step_hide_log())).toBeDefined();

        await act(async () => header.click());
        expect(rows()).toHaveLength(0);
        await act(async () => header.click());
        expect(container.querySelector('pre')).toBeNull();
    });

    it('says so when the setup was left out', async () => {
        await draw(callOf('skipped'));
        expect(container.querySelector('[role="group"][data-state="done"]')?.getAttribute('aria-label')).toBe(
            m.desktop_worktree_step_unfinished()
        );
        expect(container.textContent).toContain(m.desktop_worktree_step_unfinished());
    });
});

describe('the failure of a setup in a stream', () => {
    const items = (setup: boolean, error = REASON): StreamItem[] =>
        (
            [
                { kind: 'user', text: 'Go' },
                { ...callOf('failed', { error: REASON }), ...(!setup && { setup: undefined }) },
                { kind: 'error', text: error },
            ] as StreamItemBody[]
        ).map((body, index) => ({ id: `i${index}`, runId: 'r', seq: index + 1, at: index, body }));
    const kinds = (stream: StreamItem[]) =>
        streamBlocks(stream, false).map(block => (block.kind === 'item' ? block.item.body.kind : block.kind));

    it('shows once: in the card, or as the error where the device sends no steps or the error is another', () => {
        expect(kinds(items(true))).toEqual(['user', 'tool']);
        expect(kinds(items(false))).toEqual(['user', 'tool', 'error']);
        expect(kinds(items(true, 'Something else'))).toEqual(['user', 'tool', 'error']);
    });

    it('stays in sight in a turn the person has written past', () => {
        const next: StreamItem = { id: 'n', runId: 'r', seq: 9, at: 9, body: { kind: 'user', text: 'Again' } };

        expect(kinds([...items(true), next])).toEqual(['user', 'tool', 'user']);
    });
});
