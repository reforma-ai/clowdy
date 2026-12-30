import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ChatStatus } from './ChatIcon';

import type { BackgroundItem, Run } from '@clowdy/protocol';

const run = (background?: BackgroundItem[]): Run => ({
    id: 'run',
    projectId: 'project',
    rootRunId: 'run',
    role: 'orchestrator',
    name: 'Agent',
    summary: 'Agent',
    status: 'waiting_background',
    engine: 'fake',
    createdAt: 1,
    background,
});

const COMMAND: BackgroundItem = { id: 'bg', kind: 'command', title: 'bun run test' };

describe('chat activity status', () => {
    it.each([
        [{ status: 'running' as const }, undefined, false, false, 'Working'],
        [{ status: 'waiting_user' as const }, undefined, false, false, 'Waiting for you'],
        [{ background: [COMMAND] }, undefined, false, false, 'Waiting for background work'],
        // The work ended and the agent reports it in a turn of its own: the run still says it waits, for nothing.
        [{ background: undefined }, undefined, false, false, 'Working'],
        [{ status: 'failed' as const }, 'asking' as const, false, false, 'Failed'],
        [{ status: 'blocked' as const }, undefined, false, false, 'Blocked'],
        [{ status: 'queued' as const }, undefined, false, false, 'Queued'],
        [{ status: 'succeeded' as const }, undefined, false, true, 'Done'],
        [undefined, 'working' as const, false, false, 'Agents work inside'],
        [undefined, 'asking' as const, false, false, 'A thread is waiting for you'],
        [undefined, undefined, true, false, 'Unsent draft'],
    ])('labels the status without a native tooltip for %s', (overrides, threads, draft, unread, label) => {
        const markup = renderToStaticMarkup(
            <ChatStatus
                run={overrides ? { ...run(), ...overrides } : undefined}
                threads={threads}
                draft={draft}
                unread={unread}
            />
        );

        expect(markup).not.toContain('title=');
        expect(markup).toContain(`aria-label="${label}"`);
    });

    it('draws the time left of a question that will answer itself, the own one before that of a thread', () => {
        const countdown = (minutes: number) => ({
            from: Date.now() - 60_000,
            at: Date.now() + minutes * 60_000 - 1000,
        });
        const asking = (own: Partial<Run>, thread?: Run['autoAnswer']) =>
            renderToStaticMarkup(
                <ChatStatus
                    run={{ ...run(), ...own }}
                    threads={thread && 'asking'}
                    threadsAutoAnswer={thread}
                    className="status"
                />
            );

        const own = asking({ status: 'waiting_user', autoAnswer: countdown(3) }, countdown(1.5));
        expect(own).toContain('aria-label="Waiting for you, Auto-answer in 3 minutes"');
        expect(own).toContain('--auto-answer-left:74.');

        expect(asking({ status: 'running' }, countdown(3))).toContain(
            'aria-label="A thread is waiting for you, Auto-answer in 3 minutes"'
        );
        // A request for permission waits for as long as it takes.
        expect(asking({ status: 'waiting_user' }, countdown(3))).toContain('aria-label="Waiting for you"');
    });

    it.each(['command', 'task', 'subagent'] as const)('shows background work for a %s', kind => {
        const markup = renderToStaticMarkup(<ChatStatus run={run([{ id: 'item', kind, title: 'Work' }])} />);

        expect(markup).toContain('aria-label="Waiting for background work"');
        expect(markup).toContain('<svg');
    });

    it('shows open background work as a bolt', () => {
        const markup = renderToStaticMarkup(<ChatStatus run={run([COMMAND])} />);

        expect(markup).toContain('aria-label="Waiting for background work"');
        expect(markup).toContain('<svg');
    });

    it('gives a question for the user priority over background work', () => {
        const markup = renderToStaticMarkup(<ChatStatus run={{ ...run(), awaitingUser: true }} />);

        expect(markup).toContain('aria-label="Waiting for you"');
        expect(markup).toContain('data-tone="accent"');
    });

    it('keeps the working indicator when the agent is answering', () => {
        const markup = renderToStaticMarkup(<ChatStatus run={{ ...run(), status: 'running' }} />);

        expect(markup).toContain('aria-label="Working"');
        expect(markup).toContain('data-live="true"');
    });

    it('renders the compact work-progress pill beside the green dot when enabled on active runs', () => {
        const workPlan = {
            steps: [
                { title: 'Read files', status: 'completed' as const },
                { title: 'Update UI', activeTitle: 'Updating UI', status: 'in_progress' as const },
                { title: 'Run tests', status: 'pending' as const },
            ],
        };

        const active = renderToStaticMarkup(
            <ChatStatus run={{ ...run(), status: 'running', workPlan }} showWorkProgress />
        );
        expect(active).toContain('data-work-progress');
        expect(active).toContain('--work-progress:33.3%');
        expect(active).toContain('data-live="true"');
        expect(active).not.toContain('data-ring="true"');
        expect(active).toContain('1/3');
        expect(active.indexOf('1/3')).toBeLessThan(active.lastIndexOf('data-tone="success"'));
        expect(active).toContain('aria-label="Updating UI, 1 of 3 done"');

        const background = renderToStaticMarkup(<ChatStatus run={{ ...run([COMMAND]), workPlan }} showWorkProgress />);
        expect(background).toContain('data-work-progress');
        expect(background).not.toContain('data-live="true"');
        expect(background).not.toContain('data-ring="true"');
        expect(background).toContain('1/3');

        const waiting = renderToStaticMarkup(
            <ChatStatus run={{ ...run(), status: 'running', awaitingUser: true, workPlan }} showWorkProgress />
        );
        expect(waiting).not.toContain('data-work-progress');
        expect(waiting).toContain('data-tone="accent"');
        expect(waiting).not.toContain('data-live="true"');
        expect(waiting).toContain('aria-label="Waiting for you"');

        const unreadDone = renderToStaticMarkup(
            <ChatStatus
                run={{
                    ...run(),
                    status: 'succeeded',
                    workPlan: {
                        steps: [
                            { title: 'Read files', status: 'completed' },
                            { title: 'Update UI', status: 'completed' },
                            { title: 'Run tests', status: 'completed' },
                        ],
                    },
                }}
                unread
                showWorkProgress
            />
        );
        expect(unreadDone).not.toContain('data-work-progress');
        expect(unreadDone).toContain('data-tone="warning"');
        expect(unreadDone).toContain('aria-label="Done"');

        const failed = renderToStaticMarkup(
            <ChatStatus run={{ ...run(), status: 'failed', workPlan }} showWorkProgress />
        );
        expect(failed).toContain('data-work-progress');
        expect(failed).toContain('data-tone="danger"');
        expect(failed).toContain('aria-label="Failed, 1 of 3 done"');

        const draftOnly = renderToStaticMarkup(
            <ChatStatus run={{ ...run(), status: 'succeeded', workPlan }} draft showWorkProgress />
        );
        expect(draftOnly).not.toContain('data-work-progress');
        expect(draftOnly).toContain('aria-label="Unsent draft"');

        const inside = renderToStaticMarkup(
            <ChatStatus run={{ ...run([COMMAND]), workPlan }} threads="working" agentsInside={2} showWorkProgress />
        );
        expect(inside).toContain('data-work-progress');
        expect(inside).toContain('data-ring="true"');
        expect(inside).not.toContain('data-live="true"');
        expect(inside).toContain('1/3');
        expect(inside).toContain('aria-label="2 agents work inside, 1 of 3 done"');

        const idleWithThreads = renderToStaticMarkup(
            <ChatStatus
                run={{ ...run(), status: 'succeeded', workPlan }}
                threads="working"
                agentsInside={2}
                showWorkProgress
            />
        );
        expect(idleWithThreads).toContain('data-work-progress');
        expect(idleWithThreads).toContain('data-ring="true"');
        expect(idleWithThreads).not.toContain('data-live="true"');
        expect(idleWithThreads).toContain('1/3');

        const collapsedIcon = renderToStaticMarkup(<ChatStatus run={{ ...run(), status: 'running', workPlan }} />);
        expect(collapsedIcon).not.toContain('data-work-progress');
    });
});
