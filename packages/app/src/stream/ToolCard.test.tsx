// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { filesManagerOf } from '../features/files/openInFiles';
import { RootStore, RootStoreProvider } from '../stores';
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
    it('opens the spawned child from its title chip', async () => {
        const open = vi.fn();
        await act(async () =>
            root.render(
                <StreamLinksContext value={{ hasChat: id => id === 'child', onOpenChat: open }}>
                    <ToolCard
                        call={call({
                            name: 'Bash',
                            input: { command: 'clowdy thread spawn --prompt-file ./brief' },
                            output: '{"threadId":"child","title":"Review","state":"working"}',
                        })}
                    />
                </StreamLinksContext>
            )
        );
        const chip = [...container.querySelectorAll('button')].find(button => button.textContent === 'Review');
        await act(async () => chip?.click());
        expect(open).toHaveBeenCalledWith('child');
    });

    it('shows a created task through its chip without repeating its description', async () => {
        const open = vi.fn();
        const store = new RootStore(new FixtureTransport());
        await store.load();
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext
                        value={{ taskOfKey: key => ({ id: 'task-1', key, title: 'Fix' }), onOpenTask: open }}
                    >
                        <ToolCard
                            call={call({
                                name: 'Bash',
                                input: { command: 'clowdy task create Fix' },
                                output: '{"task":{"key":"CLO-12","title":"Fix","description":"More","parent":{"key":"CLO-1"}}}',
                            })}
                        />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Created task');
        expect(container.textContent).not.toContain('More');
        expect(container.querySelector('[aria-label^="Show details:"]')).toBeNull();
        await act(async () => container.querySelector('button')?.click());
        expect(open).toHaveBeenCalledWith('task-1');
        store.dispose();
    });
    it('shows a Codex shell wrapper as the completed operation', async () => {
        await draw({
            name: 'exec_command',
            input: { command: "/bin/zsh -lc 'clowdy task list'" },
            output: '{"tasks":[]}',
        });
        expect(container.textContent).toContain('Listed 0 tasks');
        expect(container.textContent).not.toContain('/bin/zsh');
    });

    it('shows a documented heredoc in a Codex wrapper without a completed shell disclosure', async () => {
        const command = `/bin/zsh -lc 'clowdy thread spawn --title "Fix the login bug" --prompt-file - <<'\\''EOF'\\''\nReview the login flow\nEOF'`;
        await draw({ name: 'exec_command', input: { command }, state: 'running', output: undefined });
        expect(container.textContent).toContain('Starting thread: Fix the login bug');
        await draw({
            name: 'exec_command',
            input: { command },
            output: JSON.stringify({
                threadId: 'cht_1',
                title: 'Fix the login bug',
                state: 'working',
                note: 'The daemon sends you a message each time this thread stops, with its final answer, and starts a turn of yours for it when you are at rest. Do not poll it or wait for it in a loop: go on with your own work, or end your turn if you have none.',
            }),
        });
        expect(container.textContent).toContain('Started thread');
        expect(container.textContent).toContain('Fix the login bug');
        expect(container.querySelector('button')).toBeNull();
        expect(container.textContent).not.toContain('Review the login flow');
    });

    it('shows quiet board posts and inline thread starts without echoing the input', async () => {
        await draw({ name: 'Bash', input: { command: 'clowdy board post "I own the schema"' }, output: '' });
        expect(container.textContent).toContain('Posted to board');
        expect(container.textContent).not.toContain('I own the schema');
        await draw({
            name: 'Bash',
            input: { command: 'clowdy thread spawn --title Check --prompt "Inspect the protocol"' },
            output: '{"threadId":"cht_1","runId":"run_1","title":"Check","state":"working"}',
        });
        expect(container.textContent).toContain('Started thread');
        expect(container.textContent).not.toContain('Inspect the protocol');
        expect(container.querySelector('button')).toBeNull();
    });

    it('shows worktree board broadcasts with recipient count and expandable details', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy board post --broadcast "Protocol regenerated"' },
            output: JSON.stringify({
                text: 'Protocol regenerated',
                broadcast: {
                    worktree: '/repo',
                    delivered: [{ chatId: 'cht_2', title: 'Peer', delivery: 'steered' }],
                },
            }),
        });
        expect(container.textContent).toContain('Broadcast to worktree');
        expect(container.textContent).toContain('1 chat');
        expect(container.textContent).not.toContain('Protocol regenerated');
        await act(async () => header().click());
        expect(container.textContent).toContain('Protocol regenerated');
        expect(container.textContent).toContain('Peer');
    });

    it('retains an exceptional spawn note in its details', async () => {
        const command = 'clowdy thread spawn --title Fix --prompt-file ./prompt.md';
        await draw({
            name: 'Bash',
            input: { command },
            output: JSON.stringify({ threadId: 'cht_1', title: 'Fix', state: 'working', note: 'Special condition' }),
        });
        expect(container.textContent).toContain('Started thread');
        await act(async () => header().click());
        expect(container.textContent).toContain('Special condition');
    });

    it('leaves compound Codex shell commands in the shell display', async () => {
        await draw({
            name: 'exec_command',
            input: { command: "/bin/zsh -lc 'clowdy task list && clowdy git pr-attribution'" },
            output: '{"tasks":[]}\n{"enabled":true}',
        });
        expect(container.textContent).toContain('/bin/zsh');
        expect(container.textContent).not.toContain('Listed tasks');
    });

    it('keeps question choices and answers available through the shell display', async () => {
        const command = 'clowdy chat read cht_123';
        const output = JSON.stringify({
            chatId: 'cht_123',
            title: 'Design',
            messages: [{ role: 'question', text: 'Pick one', options: [{ id: 'a', label: 'Yes' }], answer: 'a' }],
        });
        await draw({ name: 'Bash', input: { command }, output });
        expect(header().textContent).toContain('Clowdy chat read');
        await act(async () => header().click());
        expect(container.textContent).toContain('Yes');
        expect(container.textContent).toContain('answer');
    });

    it('shows workflow status counts and identifies a truncated result', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy workflow status wfr_123' },
            output: JSON.stringify({
                runId: 'wfr_123',
                state: 'succeeded',
                phase: 'Review',
                calls: { total: 3, failed: 0 },
                result: { text: 'Part of the result', chars: 9000, truncated: true },
            }),
        });
        await act(async () => header().click());
        expect(container.textContent).toContain('total 3');
        expect(container.textContent).toContain('9000 characters total');
        expect(container.textContent).toContain('Part of the result');
    });

    it('shows worktree location when a thread is spawned', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy thread spawn --title Fix --prompt Review --worktree' },
            output: JSON.stringify({
                threadId: 'cht_1',
                title: 'Fix',
                state: 'working',
                worktree: { path: '/tmp/fix', branch: 'clowdy/fix', base: 'next' },
            }),
        });
        await act(async () => header().click());
        expect(container.textContent).toContain('/tmp/fix');
        expect(container.textContent).toContain('clowdy/fix');
    });

    it.each([
        ['clowdy task list', '{"tasks":[{"key":"CLO-123","title":"Repair"}]}', 'Listed 1 task', 'Repair'],
        [
            'clowdy chat read cht_123',
            '{"chatId":"cht_123","title":"Design","messages":[{"text":"Hello"}]}',
            'Read chat',
            'Hello',
        ],
    ])('shows meaningful results for %s', async (command, output, title, detail) => {
        await draw({ name: 'Bash', input: { command }, output });
        expect(container.textContent).toContain(title);
        await act(async () => header().click());
        expect(container.textContent).toContain(detail);
    });

    it.each([
        ['Bash', { command: 'clowdy thread tell cht_123 --mode queue "Please check"' }],
        ['exec_command', { cmd: '"$CLOWDY_CLI" thread tell cht_123 --mode queue "Please check"' }],
        ['shell', { command: 'clowdy thread tell cht_123 --mode queue "Please check"' }],
    ])('shows a short queued message for %s', async (name, input) => {
        await draw({
            name,
            input,
            output: '{"delivery":"queued"}',
        });
        expect(container.textContent).not.toContain('Please check');
        expect(container.textContent).toContain('cht_123');
        expect(container.querySelector('button')).toBeNull();
    });

    it.each([
        [
            'clowdy workflow status wfr_123',
            '{"runId":"wfr_123","state":"failed","error":"Worker failed"}',
            'Worker failed',
        ],
        ['clowdy workflow validate --name check', '{"ok":false,"errors":[{"message":"Syntax error"}]}', 'Syntax error'],
    ])('preserves errors from %s', async (command, output, error) => {
        await draw({ name: 'Bash', input: { command }, output });
        expect(header().textContent).toContain('Clowdy workflow');
        await act(async () => header().click());
        expect(container.textContent).toContain(error);
    });

    it('shows a completed workflow start with its run identifier', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy workflow run --name review' },
            output: '{"runId":"wfr_ABC123","state":"running"}',
        });
        expect(container.textContent).toContain('Started workflow');
        expect(container.textContent).toContain('review');
        expect(container.textContent).toContain('wfr_ABC123');
        expect(container.querySelector('button')).toBeNull();
    });

    it('distinguishes a workflow waiting for a place', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy workflow run --name review' },
            output: '{"runId":"wfr_ABC123","state":"queued"}',
        });
        expect(container.textContent).toContain('Queued workflow');
        expect(container.textContent).toContain('wfr_ABC123');
    });

    it('keeps workflow arguments accessible in the shell details', async () => {
        const command = `clowdy workflow run --name review --args '{"scope":"desktop"}'`;
        await draw({ name: 'Bash', input: { command }, output: '{"runId":"wfr_ABC123","state":"running"}' });
        await act(async () => header().click());
        expect(container.textContent).toContain('desktop');
    });

    it('keeps an unrecognized workflow result in the shell details', async () => {
        const output = '{"runId":"wfr_ABC123","state":"unknown"}';
        await draw({ name: 'Bash', input: { command: 'clowdy workflow run --name review' }, output });
        await act(async () => header().click());
        expect(container.textContent).toContain(output);
    });

    it('keeps a workflow stop that changed nothing in the shell display', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy workflow stop wfr_ABC123' },
            output: '{"runId":"wfr_ABC123","state":"succeeded","changed":false,"message":"Already finished"}',
        });
        await act(async () => header().click());
        expect(container.textContent).toContain('Already finished');
    });

    it('shows the resulting worktree branch', async () => {
        await draw({
            name: 'shell',
            input: { command: 'clowdy worktree name fix-test' },
            output: '{"branch":"clowdy/fix-test","previous":"clowdy/old"}',
        });
        expect(container.textContent).toContain('clowdy/fix-test');
        expect(container.textContent).toContain('clowdy/old');
        expect(container.querySelector('button')).toBeNull();
    });

    it('preserves an incomplete worktree result', async () => {
        const output = '{"branch":"clowdy/fix-test"}';
        await draw({ name: 'shell', input: { command: 'clowdy worktree name fix-test' }, output });
        await act(async () => header().click());
        expect(container.textContent).toContain(output);
    });
    it('presents a completed task status update on one line', async () => {
        const store = new RootStore(new FixtureTransport());
        await store.load();
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext
                        value={{
                            taskOfKey: key =>
                                key === 'CLO-345' ? { id: 't1', key, title: 'Fix the issue' } : undefined,
                        }}
                    >
                        <ToolCard
                            call={call({
                                name: 'exec_command',
                                input: { cmd: '"$CLOWDY_CLI" task update CLO-345 --status Done' },
                                output: '{"task":{"key":"CLO-345","status":"Done"}}',
                            })}
                        />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('TaskCLO-345status set to Done');
        expect(container.querySelectorAll('button')).toHaveLength(1);
        store.dispose();
    });

    it('opens a task read through its chip without a result disclosure', async () => {
        const store = new RootStore(new FixtureTransport());
        await store.load();
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ taskOfKey: key => ({ id: 't1', key, title: 'Fix' }) }}>
                        <ToolCard
                            call={call({
                                name: 'Bash',
                                input: { command: 'clowdy task get CLO-345' },
                                output: '{"task":{"key":"CLO-345","title":"Fix","description":"Private details"}}',
                            })}
                        />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Read task');
        expect(container.textContent).toContain('CLO-345');
        expect(container.textContent).not.toContain('Private details');
        expect(container.querySelector('[aria-label="Show details"]')).toBeNull();
        store.dispose();
    });

    it('recognizes a quoted prompt heredoc while running and after a successful spawn', async () => {
        const command =
            "clowdy thread spawn --role code --title 'Fix tools' --prompt-file - <<'EOF'\nInspect && fix\nEOF";
        await draw({ name: 'Bash', input: { command }, state: 'running', output: undefined });
        expect(container.textContent).toContain('Starting thread: Fix tools');
        await draw({ name: 'Bash', input: { command }, output: '{"threadId":"cht_1","title":"Fix tools"}' });
        expect(container.textContent).toContain('Started thread');
        expect(container.textContent).toContain('Fix tools');
        expect(container.querySelector('button')).toBeNull();
    });

    it('does not treat a prompt value as the thread title', async () => {
        await draw({
            name: 'Bash',
            input: { command: ['clowdy', 'thread', 'spawn', '--prompt', '--title', '--role', 'code'] },
            state: 'running',
            output: undefined,
        });
        expect(container.textContent).toContain('Starting thread');
        expect(container.textContent).not.toContain('Starting thread:');
    });

    it('uses the returned thread title for a completed file-backed spawn', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy thread spawn --title Requested --prompt-file ./prompt.md' },
            output: '{"threadId":"cht_1","title":"Actual"}',
        });
        expect(container.textContent).toContain('Started thread');
        expect(container.textContent).toContain('Actual');
        expect(container.querySelector('button')).toBeNull();
    });

    it('keeps a failed spawn visible without claiming success', async () => {
        const command = "clowdy thread spawn --title Fix --prompt-file - <<'EOF'\nWork\nEOF";
        await draw({ name: 'Bash', input: { command }, state: 'error', error: 'Denied', output: '' });
        expect(header().textContent).toContain('Thread spawn: Fix');
        expect(header().textContent).not.toContain('Started');
        await act(async () => header().click());
        expect(container.textContent).toContain('Denied');
    });

    it('keeps a location and a description update readable when the task is linked', async () => {
        const store = new RootStore(new FixtureTransport());
        await store.load();
        const links = {
            taskOfKey: (key: string) => (key === 'CLO-345' ? { id: 't1', key, title: 'Fix the issue' } : undefined),
        };
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={links}>
                        <ToolCard
                            call={call({
                                name: 'Bash',
                                input: { command: 'clowdy task location-add CLO-345 --path /work/clowdy' },
                                output: JSON.stringify({
                                    task: { key: 'CLO-345', title: 'Fix the issue' },
                                    location: { path: '/work/clowdy', chatId: 'cht_1' },
                                }),
                            })}
                        />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).not.toContain('/work/clowdy');
        expect(container.textContent).not.toContain('cht_1');
        const locationDetails = container.querySelector<HTMLButtonElement>('[aria-label^="Show details:"]');
        expect(locationDetails?.getAttribute('aria-expanded')).toBe('false');
        await act(async () => locationDetails?.click());
        expect(container.textContent).toContain('/work/clowdy');
        expect(container.textContent).not.toContain('cht_1');
        await act(async () => root.render(null));

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={links}>
                        <ToolCard
                            call={call({
                                name: 'Bash',
                                input: { command: 'clowdy task update CLO-345 --description "Keep the redirect"' },
                                output: JSON.stringify({
                                    task: {
                                        key: 'CLO-345',
                                        title: 'Fix the issue',
                                        description: 'Keep the redirect',
                                        status: 'In progress',
                                    },
                                }),
                            })}
                        />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).not.toContain('Keep the redirect');
        expect(container.querySelector('[aria-label^="Show details:"]')).toBeNull();
        store.dispose();
    });

    it.each([
        ['a pipeline', 'clowdy task update CLO-345 --status Done | cat', '{"task":{"key":"CLO-345","status":"Done"}}'],
        ['a redirect', 'clowdy task update CLO-345 --status Done > out', '{"task":{"key":"CLO-345","status":"Done"}}'],
        ['shell expansion', 'clowdy task update CLO-345 --title !event', '{"task":{"key":"CLO-345","title":"event"}}'],
        ['an incomplete result', 'clowdy task update CLO-345 --status Done', '{"task":'],
        [
            'a JSON failure',
            'clowdy task update CLO-345 --status Done --json',
            '{"ok":false,"error":{"message":"Denied"}}',
        ],
    ])('keeps %s in the ordinary shell display', async (_case, command, output) => {
        await draw({ name: 'Bash', input: { command }, output });
        await act(async () => header().click());
        expect(container.textContent).toContain(command);
        expect(container.textContent).toContain(output);
    });

    it('does not report success while an update is running', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy task update CLO-345 --status Done' },
            state: 'running',
            output: undefined,
        });
        expect(header().textContent).not.toContain('status set');
    });

    it('keeps task results accessible when the task cannot be linked', async () => {
        const output = '{"task":{"key":"CLO-345","status":"Done"}}';
        await draw({ name: 'Bash', input: { command: 'clowdy task update CLO-345 --status Done' }, output });
        await act(async () => header().click());
        expect(container.textContent).toContain(output);
    });

    it('keeps a task comment accessible instead of hiding its body', async () => {
        const body = 'The useful finding needs more detail. '.repeat(4);
        const command = `clowdy task comment CLO-345 "${body}"`;
        await draw({ name: 'Bash', input: { command }, output: JSON.stringify({ comment: { body }, total: 1 }) });
        await act(async () => header().click());
        expect(container.textContent).toContain(body);
    });

    it('shows a short task comment even when its task is unavailable', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'clowdy task comment CLO-123 "Found it"' },
            output: '{"comment":{"body":"Found it"},"total":1}',
        });
        expect(container.textContent).toContain('CLO-123');
        expect(container.textContent).toContain('Found it');
        expect(container.querySelector('button')).toBeNull();
    });

    it('does not mistake a title containing an option name for a status update', async () => {
        const command = "clowdy task update CLO-345 --title '--status'";
        await act(async () =>
            root.render(
                <StreamLinksContext value={{ taskOfKey: key => ({ id: 't1', key, title: '--status' }) }}>
                    <ToolCard
                        call={call({
                            name: 'Bash',
                            input: { command },
                            output: '{"task":{"key":"CLO-345","status":"Done"}}',
                        })}
                    />
                </StreamLinksContext>
            )
        );
        expect(header().textContent).toContain('Clowdy task update');
        await act(async () => header().click());
        expect(container.textContent).toContain(command);
    });

    it('keeps task creation details when the created task is not yet available', async () => {
        const output = '{"task":{"key":"CLO-345","title":"A useful title"}}';
        await draw({ name: 'Bash', input: { command: 'clowdy task create "A useful title"' }, output });
        await act(async () => header().click());
        expect(container.textContent).toContain('A useful title');
    });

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

    it('renders Antigravity run_command with toolSummary title, CommandLine body and clowdy/git activity', async () => {
        await draw({
            name: 'run_command',
            input: { CommandLine: 'bun test', WaitMsBeforeAsync: 5000, toolSummary: 'Unit test run' },
            output: '2 passed',
        });

        expect(header().textContent).toContain('Unit test run');
        await act(async () => header().click());
        expect(container.querySelector('pre')?.textContent).toBe('$ bun test\n\n2 passed');
        expect(container.textContent).not.toContain('WaitMsBeforeAsync');

        await draw({
            name: 'run_command',
            input: { CommandLine: 'git status', WaitMsBeforeAsync: 5000, toolSummary: 'Git status check' },
            output: 'On branch main',
        });

        expect(header().textContent).toBe('Git status');
        expect(container.querySelector('pre')?.textContent).toBe('$ git status\n\nOn branch main');
        expect(container.textContent).not.toContain('WaitMsBeforeAsync');

        await draw({
            name: 'run_command',
            input: { CommandLine: 'clowdy task list', toolSummary: 'List tasks' },
            output: '{"tasks":[]}',
        });
        expect(container.textContent).toContain('Listed 0 tasks');

        await act(async () =>
            root.render(
                <StreamLinksContext value={{ cwd: '/work/project' }}>
                    <ToolCard
                        call={call({ name: 'read_file', input: { Path: '/work/project/src/a.ts', StartLine: 1 } })}
                    />
                </StreamLinksContext>
            )
        );
        expect(container.textContent).toContain('Reading file');
        expect(container.querySelector('code')?.textContent).toBe('src/a.ts');
    });

    it('renders Codex MCP calls with MCP icon, formatted tool name, and unwrapped arguments list', async () => {
        await draw({
            name: 'Bash',
            input: { server: 'codegraph', tool: 'codegraph_explore', arguments: { query: 'RichInput', maxFiles: 3 } },
            output: '[]',
        });
        expect(header().textContent).toContain('Call');
        expect(header().querySelector('code')?.textContent).toBe('codegraph explore');
        await act(async () => header().click());
        expect(container.textContent).not.toContain('"server"');
        expect(container.textContent).not.toContain('"arguments"');
        expect([...container.querySelectorAll('dt')].map(el => el.textContent)).toEqual(['query', 'maxFiles']);
        expect([...container.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['RichInput', '3']);
    });

    it('renders Antigravity call_mcp_tool calls with MCP icon, formatted tool name, and unwrapped arguments list', async () => {
        await draw({
            name: 'call_mcp_tool',
            input: { ServerName: 'codegraph', ToolName: 'codegraph_explore', Arguments: { query: 'describeTool' } },
            output: '[]',
        });
        expect(header().textContent).toContain('Call');
        expect(header().querySelector('code')?.textContent).toBe('codegraph explore');
        await act(async () => header().click());
        expect(container.textContent).not.toContain('"ServerName"');
        expect(container.textContent).not.toContain('"Arguments"');
        expect([...container.querySelectorAll('dt')].map(el => el.textContent)).toEqual(['query']);
        expect([...container.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['describeTool']);
    });

    it('renders Claude mcp__ calls with MCP icon, Call verb, and arguments list', async () => {
        await draw({
            name: 'mcp__codegraph__codegraph_explore',
            input: { query: 'describeTool', maxFiles: 6 },
            output: '[]',
        });
        expect(header().textContent).toContain('Call');
        expect(header().querySelector('code')?.textContent).toBe('codegraph explore');
        await act(async () => header().click());
        expect([...container.querySelectorAll('dt')].map(el => el.textContent)).toEqual(['query', 'maxFiles']);
        expect([...container.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['describeTool', '6']);
    });

    it('does not show an empty body for MCP calls with no arguments or output', async () => {
        await draw({
            name: 'call_mcp_tool',
            input: { ServerName: 'codegraph', ToolName: 'list_projects', Arguments: {} },
            state: 'running',
            output: undefined,
        });
        expect(container.textContent).toContain('Call');
        expect(container.querySelector('code')?.textContent).toBe('list projects');
        expect(container.querySelector('button')).toBeNull();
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

    it('shows the one string of a record input as it is, without the key the title already shows', async () => {
        await draw({
            name: 'create_task',
            input: { title: 'Update the form', note: 'say "hi"\nthen leave' },
            output: '',
        });

        await act(async () => header().click());

        expect(container.querySelector('pre')?.textContent).toBe('say "hi"\nthen leave');
        expect(container.textContent).not.toContain('Input');
        expect(container.textContent).not.toContain('{');
    });

    it('is no button when there is nothing to open', async () => {
        await draw({ name: 'create_task', input: { title: 'Update the form' }, output: '' });

        expect(container.textContent).toContain('Update the form');
        expect(container.querySelector('button')).toBeNull();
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

            expect(container.textContent).toContain('Preparing workspace');
            expect(container.querySelector('code')?.textContent).toBe('clowdy/ab12cd34');
            expect(container.innerHTML).toMatch(/shimmer/i);
            expect(container.querySelector('button')).toBeNull();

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

    it('renders git commands with their action icon, tool name, and standard bash body', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'git commit -m "feat: add git cards"', description: 'Create a commit' },
            output: '[next abc1234] feat: add git cards',
        });
        expect(header().textContent).toBe('Git commit');
        expect(header().querySelector('code')).toBeNull();
        const commitIcon = header().querySelector('svg')?.outerHTML;

        await draw({
            name: 'Bash',
            input: { command: 'git checkout next' },
            output: "Switched to branch 'next'",
        });
        expect(header().textContent).toContain('Git checkout');
        expect(header().querySelector('code')?.textContent).toBe('next');
        const branchIcon = header().querySelector('svg')?.outerHTML;
        expect(branchIcon).not.toBe(commitIcon);

        await draw({
            name: 'Bash',
            input: { command: 'rtk git diff' },
            output: 'diff --git a/a.ts b/a.ts',
        });
        expect(header().textContent).toBe('Git diff');
        await act(async () => header().click());
        expect(container.querySelector('pre')?.textContent).toBe('$ rtk git diff\n\ndiff --git a/a.ts b/a.ts');
    });

    it.each([
        {
            command: 'git diff --stat; tail -13 README.md',
            output: 'README.md\n 1 file changed, 4 insertions(+)',
            title: `${m.desktop_shell_git_stat()}; ${m.desktop_tool_verb_read_file()}`,
        },
        {
            command: "sed -n '1,45p' hooks.ts; tail -32 Screen.tsx; cat config.ts list.ts root.ts; head hooks.ts",
            output: "import { createContext } from 'react';",
            title: m.desktop_tool_verb_read_files({ count: 5 }),
        },
        {
            command: 'rg first src && rg second src; bun run test first; bun run test second; rg third src',
            output: '1 pass\n0 fail',
            title: `${m.desktop_shell_repeated({ action: m.desktop_shell_search_code(), count: 2 })}; ${m.desktop_shell_repeated({ action: m.desktop_shell_test(), count: 2 })}; ${m.desktop_shell_search_code()}`,
        },
    ])('summarizes $command and keeps its original output available', async ({ command, output, title }) => {
        await draw({ name: 'exec_command', input: { cmd: command }, output });

        expect(header().textContent).toBe(title);
        await act(async () => header().click());
        expect(container.querySelector('pre')?.textContent).toBe(`$ ${command}\n\n${output}`);
        expect(container.querySelector('[data-shell-result]')).toBeNull();
    });

    it('opens a captured search match at its line while preserving the raw command and output', async () => {
        const command = "rg -n 'price' src";
        const output = 'src/booking/price.ts:2:  export const price = 1;';
        const folder = { id: 'fld_car_rental', path: '/Users/dev/car-rental' };
        const store = new RootStore(new FixtureTransport());
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <ToolCard
                            call={call({ name: 'exec_command', input: { cmd: command, workdir: folder.path }, output })}
                        />
                    </RootStoreProvider>
                )
            );
            await act(async () => header().click());
            expect(container.querySelector('pre')?.textContent).toBe(`$ ${command}\n\n${output}`);
            await act(async () => {
                container.querySelector<HTMLButtonElement>('li button')!.click();
                await vi.waitFor(async () => {
                    const tab = (await filesManagerOf(store, FIXTURE_PROJECT_ID, { folder })).tabs.active;
                    expect([tab?.path, tab?.selection?.from]).toEqual(['src/booking/price.ts', { line: 2, column: 1 }]);
                });
            });
        } finally {
            store.dispose();
        }
    });

    it('treats a numeric prefix in filename-free rg output as raw text', async () => {
        const command = "rg -n '42' src/a.ts";
        const output = '1:42:matching content';
        await draw({ name: 'exec_command', input: { cmd: command }, output });
        await act(async () => header().click());
        expect(container.querySelector('li')).toBeNull();
        expect(container.querySelector('pre')?.textContent).toBe(`$ ${command}\n\n${output}`);
    });

    it('renders a Git patch with its line types while preserving the captured text', async () => {
        const output = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+after\n';
        await draw({ name: 'exec_command', input: { cmd: 'git diff' }, output });

        await act(async () => header().click());
        const pre = container.querySelector('pre');
        expect(pre?.textContent).toBe(`$ git diff\n\n${output}`);
        expect([...pre!.querySelectorAll('span')].map(line => line.textContent)).toContain('+after');
    });

    it('reads test totals even when the test command fails', async () => {
        await draw({
            name: 'Bash',
            input: { command: 'bun test' },
            state: 'error',
            output: undefined,
            error: ' 19 pass\n 2 fail\n',
        });

        await act(async () => header().click());
        expect(container.querySelector('[data-shell-result="tests"]')?.textContent).toBe(
            `${m.desktop_shell_result_passed({ count: 19 })}${m.desktop_shell_result_failed({ count: 2 })}`
        );
    });
});
