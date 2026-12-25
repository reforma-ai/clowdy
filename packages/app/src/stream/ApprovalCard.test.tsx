// @vitest-environment happy-dom
import { Mcp, Tool } from '@clowdy/icons/14';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApprovalCard } from './ApprovalCard';

import type { ApprovalDecision, StreamItemBody } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const errors = vi.hoisted(() => vi.fn());
vi.mock('@clowdy/components/Toast', () => ({ toast: { error: errors } }));

type Approval = Extract<StreamItemBody, { kind: 'approval' }>;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    errors.mockClear();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const approval = (fields: Partial<Approval> = {}): Approval => ({
    kind: 'approval',
    approvalId: 'apv-1',
    title: 'ls -la',
    subject: { kind: 'command', command: 'ls -la' },
    decisions: ['allow_once', 'allow_always', 'reject'],
    state: 'open',
    ...fields,
});
const draw = (fields?: Partial<Approval>, onDecide?: (decision: ApprovalDecision) => void | Promise<void>) =>
    act(async () => root.render(<ApprovalCard approval={approval(fields)} onDecide={onDecide} />));
const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button')];
const button = (label: string) => buttons().find(candidate => candidate.textContent === label);
const labels = () => buttons().map(candidate => candidate.textContent);
const code = () => container.querySelector('pre')?.textContent;

describe('ApprovalCard', () => {
    describe('what is asked', () => {
        it('shows the exact site and sends the chat-scoped decision', async () => {
            const onDecide = vi.fn();
            const subject = { kind: 'site' as const, origin: 'https://example.com:8443' };

            await draw({ subject }, onDecide);
            expect(container.textContent).toContain(subject.origin);
            await act(async () => button('Allow for this chat')!.click());
            expect(onDecide.mock.calls).toEqual([['allow_always']]);

            await draw({ subject, state: 'decided', decision: 'allow_always' });
            expect(container.textContent).toContain('Allowed for this chat');
        });

        it.each([
            ['Allow once', 'allow_once', 'Allowed once'],
            ['Deny', 'reject', 'Denied'],
        ] as const)('sends and displays the site decision %s', async (label, decision, outcome) => {
            const subject = { kind: 'site' as const, origin: 'https://example.com:8443' };
            const onDecide = vi.fn();
            await draw({ subject }, onDecide);
            await act(async () => button(label)!.click());
            expect(onDecide).toHaveBeenCalledExactlyOnceWith(decision);
            await draw({ subject, state: 'decided', decision });
            expect(container.textContent).toContain(outcome);
            expect(buttons()).toHaveLength(0);
        });

        it('shows a command as a shell does, with the folder it runs in', async () => {
            await draw({ subject: { kind: 'command', command: 'bun run test', cwd: '/work/car-rental' } }, vi.fn());

            expect(container.textContent).toContain('Run this command');
            expect(code()).toBe('$ bun run test');
            expect(container.textContent).toContain('/work/car-rental');
        });

        it('cuts a long command at four lines until the rest is asked for, and cuts it again', async () => {
            const command = ['one', 'two', 'three', 'four', 'five', 'six'].join('\n');

            await draw({ subject: { kind: 'command', command } }, vi.fn());

            expect(code()).toBe('$ one\ntwo\nthree\nfour');
            expect(button('Show 2 more lines')?.getAttribute('aria-expanded')).toBe('false');

            await act(async () => button('Show 2 more lines')!.click());

            expect(code()).toBe(`$ ${command}`);
            expect(button('Show less')?.getAttribute('aria-expanded')).toBe('true');

            await act(async () => button('Show less')!.click());

            expect(code()).toBe('$ one\ntwo\nthree\nfour');
        });

        it('says "1 more line" for the one that is left, and has no toggle for a command that fits', async () => {
            await draw({ subject: { kind: 'command', command: 'a\nb\nc\nd\ne' } }, vi.fn());

            expect(button('Show 1 more line')).toBeDefined();

            await draw({ subject: { kind: 'command', command: 'a\nb\nc\nd' } }, vi.fn());

            expect(buttons().some(candidate => candidate.textContent?.startsWith('Show'))).toBe(false);
        });

        it('lists the files a change touches, one to a line', async () => {
            await draw(
                { subject: { kind: 'file_change', paths: ['src/booking/price.ts', 'src/booking/steps.tsx'] } },
                vi.fn()
            );

            expect(container.textContent).toContain('Change these files');
            expect([...container.querySelectorAll('li')].map(row => row.textContent)).toEqual([
                'src/booking/price.ts',
                'src/booking/steps.tsx',
            ]);

            await draw({ subject: { kind: 'file_change', paths: ['src/booking/price.ts'] } }, vi.fn());

            expect(container.textContent).toContain('Change this file');
        });

        it('names a tool and says what it does, from its detail or else from what the agent calls the request', async () => {
            await draw(
                {
                    title: 'Publish',
                    subject: { kind: 'tool_use', tool: 'mcp__docs__publish', detail: 'Publish "Rules" to the docs' },
                },
                vi.fn()
            );

            expect(container.textContent).toContain('Use mcp__docs__publish');
            expect(container.textContent).toContain('Publish "Rules" to the docs');
            expect(container.textContent).not.toContain('Publish.');

            await draw(
                { title: 'Create a page in the docs', subject: { kind: 'tool_use', tool: 'mcp__docs__create' } },
                vi.fn()
            );

            expect(container.textContent).toContain('Create a page in the docs');

            // A title that only repeats the tool's name adds nothing.
            await draw(
                { title: 'mcp__docs__create', subject: { kind: 'tool_use', tool: 'mcp__docs__create' } },
                vi.fn()
            );

            expect(container.textContent?.match(/mcp__docs__create/g)).toHaveLength(1);
        });

        it.each([
            {
                name: 'an explicit MCP approval',
                fields: { subject: { kind: 'tool_use', tool: 'Register server', icon: 'mcp' } },
                Icon: Mcp,
            },
            {
                name: 'an older add request',
                fields: { subject: { kind: 'tool_use', tool: 'Add MCP server', detail: 'Server: docs' } },
                Icon: Mcp,
            },
            {
                name: 'an older replace request',
                fields: { subject: { kind: 'tool_use', tool: 'Replace MCP server', detail: 'Server: docs' } },
                Icon: Mcp,
            },
            {
                name: 'an agent tool call with the same title',
                fields: {
                    toolCallId: 'tool-1',
                    subject: { kind: 'tool_use', tool: 'Add MCP server', detail: 'Server: docs' },
                },
                Icon: Tool,
            },
        ] as const)('shows the correct icon for $name', async ({ fields, Icon }) => {
            await draw(fields);

            const expected = document.createElement('div');
            expected.innerHTML = renderToStaticMarkup(<Icon />);
            expect(container.querySelector('svg')?.innerHTML).toBe(expected.querySelector('svg')!.innerHTML);
        });
    });

    describe('while it waits', () => {
        it('reports a rejected site decision and permits another attempt', async () => {
            const subject = { kind: 'site' as const, origin: 'https://example.com' };
            const onDecide = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
            await draw({ subject }, onDecide);
            await act(async () => button('Allow once')!.click());
            expect(errors).toHaveBeenCalledWith({ message: 'Could not submit the decision' });
            expect(button('Allow once')!.disabled).toBe(false);
            await act(async () => button('Deny')!.click());
            expect(onDecide.mock.calls).toEqual([['allow_once'], ['reject']]);
        });
        it('has a button for each answer the agent allows, Deny first and Allow once last', async () => {
            await draw({}, vi.fn());

            expect(labels().filter(label => ['Deny', 'Allow for session', 'Allow once'].includes(label ?? ''))).toEqual(
                ['Deny', 'Allow for session', 'Allow once']
            );

            const onDecide = vi.fn();
            await draw({ decisions: ['allow_once', 'reject'] }, onDecide);

            expect(labels()).toEqual(['Deny', 'Allow']);
            await act(async () => button('Allow')!.click());
            expect(onDecide).toHaveBeenCalledExactlyOnceWith('allow_once');

            await draw({ decisions: ['reject'] }, vi.fn());

            expect(labels()).toEqual(['Deny']);
        });

        it('makes Allow once the contrast button and Deny a ghost one in the danger color', async () => {
            await draw({}, vi.fn());

            const traits = (label: string) => [
                button(label)!.getAttribute('data-variant'),
                button(label)!.getAttribute('data-color'),
            ];

            expect(traits('Allow once')).toEqual(['filled', 'contrast']);
            expect(traits('Allow for session')).toEqual(['bordered', 'secondary']);
            expect(traits('Deny')).toEqual(['ghost', 'danger']);
        });

        it('sends the answer a button stands for', async () => {
            const onDecide = vi.fn();

            await draw({}, onDecide);
            await act(async () => button('Allow once')!.click());
            await act(async () => button('Allow for session')!.click());
            await act(async () => button('Deny')!.click());

            expect(onDecide.mock.calls).toEqual([['allow_once'], ['allow_always'], ['reject']]);
        });

        it('spins the button that was pressed and holds the others until the answer is taken, then lets the person try again', async () => {
            let finish: () => void = () => undefined;
            const onDecide = vi.fn(
                () =>
                    new Promise<void>(resolve => {
                        finish = resolve;
                    })
            );

            await draw({}, onDecide);
            await act(async () => button('Allow once')!.click());

            expect(button('Allow once')!.hasAttribute('data-pending')).toBe(true);
            expect(button('Deny')!.disabled).toBe(true);
            expect(button('Allow for session')!.disabled).toBe(true);

            // A second press while one is on its way sends nothing.
            await act(async () => button('Deny')!.click());

            expect(onDecide).toHaveBeenCalledTimes(1);

            await act(async () => finish());

            expect(button('Allow once')!.hasAttribute('data-pending')).toBe(false);
            expect(button('Deny')!.disabled).toBe(false);
        });

        it('shows what another window decided while this one still waits for its own answer', async () => {
            let finish: () => void = () => undefined;
            const onDecide = vi.fn(
                () =>
                    new Promise<void>(resolve => {
                        finish = resolve;
                    })
            );

            await draw({}, onDecide);
            await act(async () => button('Allow once')!.click());
            // The item is updated in place, as the feed does when the decision came from elsewhere.
            await draw({ state: 'decided', decision: 'reject' }, onDecide);

            expect(buttons()).toHaveLength(0);
            expect(container.textContent).toContain('Denied');

            await act(async () => finish());

            expect(buttons()).toHaveLength(0);
            expect(container.textContent).toContain('Denied');
        });

        it('is only to be read when nobody can answer it', async () => {
            await draw({});

            expect(buttons()).toHaveLength(0);
            expect(container.textContent).toContain('Waiting for an answer');
            expect(code()).toBe('$ ls -la');
        });
    });

    describe('once it is not open', () => {
        const settled = async (fields: Partial<Approval>) => {
            const onDecide = vi.fn();

            // `onDecide` is given on purpose: the item's own state decides, not the caller.
            await draw(fields, onDecide);

            return onDecide;
        };

        it('says what was decided, keeps what was asked and has no buttons', async () => {
            await settled({ state: 'decided', decision: 'allow_once' });

            expect(container.textContent).toContain('Allowed once');
            expect(code()).toBe('$ ls -la');
            expect(buttons()).toHaveLength(0);

            await settled({ state: 'decided', decision: 'allow_always' });

            expect(container.textContent).toContain('Allowed for the session');

            await settled({ state: 'decided', decision: 'reject' });

            expect(container.textContent).toContain('Denied');
            expect(buttons()).toHaveLength(0);
        });

        it('puts what was decided in the heading, at its right end, and not under what was asked', async () => {
            await settled({ state: 'decided', decision: 'allow_once' });

            const heading = container.querySelector('[role="group"] > div:first-child')!;

            expect(heading.textContent).toBe('Run this commandAllowed once');
            expect(container.querySelectorAll('[role="group"] > div')).toHaveLength(2);
        });

        it('says when the agent took the request back or the daemon restarted', async () => {
            await settled({ state: 'cancelled' });

            expect(container.textContent).toContain('Cancelled');
            expect(buttons()).toHaveLength(0);

            await settled({ state: 'expired' });

            expect(container.textContent).toContain('Expired');
            expect(buttons()).toHaveLength(0);
            expect(code()).toBe('$ ls -la');
        });
    });
});
