import { describe, expect, it } from 'vitest';

import { clowdyActivity, clowdyCommand } from './clowdyActivity';

describe('Clowdy command activity', () => {
    it.each([
        [
            'task list',
            {
                tasks: [{ key: 'CLO-12', title: 'Repair', status: 'Active', parent: 'CLO-1', updatedAt: '2026-01-01' }],
                total: 5,
                shown: 1,
                counts: { active: 2 },
                archived: 1,
                nextCursor: 'opaque',
            },
            'Listed 1 of 5 tasks on this page',
            ['CLO-12 — Repair — Active', 'Parent: CLO-1', 'Tasks by category in scope: active 2', 'Archived tasks: 1'],
        ],
        ['chat search', { chats: [], nextAfter: 'opaque' }, 'Found 0 chats on this page', []],
        [
            'workflow list',
            {
                runs: [
                    {
                        runId: 'wfr_secret',
                        name: 'Review',
                        state: 'running',
                        calls: { total: 3, failed: 1 },
                        createdAt: 123,
                    },
                ],
                total: 1,
            },
            'Listed 1 workflow',
            ['Review — running', 'Calls: total 3, failed 1'],
        ],
    ])('presents useful %s results without diagnostic metadata', (command, output, heading, details) => {
        const result = clowdyActivity('Bash', { command: `clowdy ${command}` }, JSON.stringify(output), 'done');
        expect(result?.before).toBe(heading);
        for (const detail of details) expect(result?.details).toContain(detail);
        expect(result?.details ?? '').not.toContain('opaque');
        expect(result?.details ?? '').not.toContain('wfr_secret');
        expect(result?.details ?? '').not.toContain('2026-01-01');
    });
    it('retains workflow failure messages without exposing its identifier', () => {
        const output = {
            runs: [{ runId: 'wfr_secret', name: 'Review', state: 'failed', error: 'Build failed' }],
            total: 1,
        };
        const result = clowdyActivity('Bash', { command: 'clowdy workflow list' }, JSON.stringify(output), 'done');
        expect(result?.details).toContain('Build failed');
        expect(result?.details).not.toContain('wfr_secret');
    });
    it('retains task metadata names and chat worktrees in readable results', () => {
        const task = clowdyActivity(
            'Bash',
            { command: 'clowdy task list' },
            JSON.stringify({ tasks: [], statuses: [{ name: 'In progress' }], labels: ['Blocked'] }),
            'done'
        );
        const chat = clowdyActivity(
            'Bash',
            { command: 'clowdy chat search' },
            JSON.stringify({
                chats: [
                    { title: 'Research', state: 'idle', workspace: { path: '/work/research', branch: 'research' } },
                ],
            }),
            'done'
        );
        expect(task?.details).toContain('Statuses: In progress');
        expect(task?.details).toContain('Space labels: Blocked');
        expect(chat?.details).toContain('Worktree: /work/research');
    });
    it('keeps malformed lists and command errors in the shell view', () => {
        expect(
            clowdyActivity('Bash', { command: 'clowdy task list' }, '{"tasks":[],"total":-1}', 'done')
        ).toBeUndefined();
        expect(
            clowdyActivity('Bash', { command: 'clowdy workflow list' }, '{"runs":[],"error":"Denied"}', 'done')
        ).toBeUndefined();
    });
    it.each([
        [{ threads: [] }, 'Listed 0 threads', undefined],
        [{ threads: [{ title: 'Check', state: 'working' }] }, 'Listed 1 thread', undefined],
        [
            { threads: [{ title: 'A' }, { title: 'B' }], total: 7, nextCursor: 'next' },
            'Listed 2 of 7 threads on this page',
            undefined,
        ],
        [{ threads: [{ title: 'Check', state: 'failed' }], workflowWorkers: 2 }, 'Listed 1 thread', 'Check — failed'],
    ])('summarizes thread list results without hiding exceptional state', (output, before, detail) => {
        const result = clowdyActivity('Bash', { command: 'clowdy thread list' }, JSON.stringify(output), 'done');
        expect(result?.before).toBe(before);
        if (detail) expect(result?.details).toContain(detail);
        else expect(result?.details).toBeUndefined();
    });
    it('summarizes thread archive results', () => {
        const result = clowdyActivity(
            'Bash',
            { command: 'clowdy thread archive cht_1' },
            JSON.stringify({ threadId: 'cht_1', title: 'Old review', archived: true }),
            'done'
        );
        expect(result).toMatchObject({ before: 'Archived thread', after: 'Old review' });
    });
    it.each([{ threads: [{ title: 'Review', state: 'crashed' }] }, { threads: [{ title: 'Review' }], total: 0 }])(
        'falls back for inconsistent thread list results',
        output => {
            expect(
                clowdyActivity('Bash', { command: 'clowdy thread list' }, JSON.stringify(output), 'done')
            ).toBeUndefined();
        }
    );
    it('shows task dependency keys in task results', () => {
        const result = clowdyActivity(
            'Bash',
            { command: 'clowdy task get CLO-12' },
            JSON.stringify({
                task: {
                    key: 'CLO-12',
                    title: 'Fix',
                    parent: { key: 'CLO-10', title: 'Project' },
                    dependsOn: [{ key: 'CLO-11', title: 'Prepare', status: 'In progress' }],
                    blocks: [{ key: 'CLO-13', title: 'Ship', status: 'To do' }],
                },
            }),
            'done'
        );
        expect(result?.details).toContain('Depends on: CLO-11');
        expect(result?.details).toContain('Prepare — In progress');
        expect(result?.details).toContain('Parent: CLO-10 — Project');
        expect(result?.details).toContain('Blocks: CLO-13 — Ship — To do');
        expect(result?.details).not.toContain('[object Object]');
    });
    it('preserves task list progress and thread workflow affiliation', () => {
        const task = clowdyActivity(
            'Bash',
            { command: 'clowdy task list' },
            JSON.stringify({
                tasks: [
                    {
                        key: 'CLO-12',
                        title: 'Fix',
                        running: true,
                        archivedAt: '2026-01-01',
                        children: { todo: 2 },
                        checklist: { done: 1, total: 3 },
                    },
                ],
            }),
            'done'
        );
        expect(task?.details).toContain('In progress');
        expect(task?.details).toContain('Archived');
        expect(task?.details).toContain('Children: todo 2');
        expect(task?.details).toContain('Checklist: 1/3');
        const thread = clowdyActivity(
            'Bash',
            { command: 'clowdy thread list --workers' },
            JSON.stringify({
                threads: [
                    { threadId: 'cht_1', title: 'Check', state: 'working', workflow: { runId: 'wfr_1', call: 3 } },
                ],
            }),
            'done'
        );
        expect(thread?.details).toContain('Workflow: wfr_1, call 3');
    });
    it.each([
        ['task get CLO-12', { task: { key: 'CLO-12', title: 'Fix login' } }, 'Read task'],
        ['task list', { tasks: [{ key: 'CLO-12', title: 'Fix login' }] }, 'Listed 1 task'],
        ['task comments CLO-12', { comments: [{ body: 'Checked' }] }, 'Read task comments'],
        ['task comment CLO-12 Checked', { comment: { body: 'Checked' }, total: 1 }, 'Commented on task'],
        [
            'task location-add CLO-12 --chat-id cht_1 --path /tmp/a',
            { task: { key: 'CLO-12' }, location: { path: '/tmp/a' } },
            'Added task location',
        ],
        [
            'task location-update CLO-12 loc_1 --path /tmp/b',
            { task: { key: 'CLO-12' }, location: { path: '/tmp/b' } },
            'Updated task location',
        ],
        ['task location-remove CLO-12 loc_1', { task: { key: 'CLO-12' } }, 'Removed task location'],
        ['task archive CLO-12', { archived: ['CLO-12'] }, 'Archived tasks'],
        ['task unarchive CLO-12', { restored: ['CLO-12'] }, 'Restored tasks'],
        [
            'thread spawn --title Check --prompt Test',
            { threadId: 'cht_1', title: 'Check', state: 'working' },
            'Started thread',
        ],
        ['thread tell cht_1 Hello', { delivery: 'queued' }, 'Queued thread message'],
        ['thread stop cht_1', { stopped: true, state: 'stopped' }, 'Stopped thread'],
        [
            'thread wait cht_1',
            { threadId: 'cht_1', title: 'Check', state: 'idle', text: 'Finished', open: [], timedOut: false },
            'Waited for thread',
        ],
        [
            'thread output cht_1',
            { threadId: 'cht_1', title: 'Check', state: 'idle', text: 'Finished', open: [] },
            'Read thread output',
        ],
        [
            'thread log cht_1',
            { threadId: 'cht_1', title: 'Check', state: 'working', lines: ['Started'] },
            'Read thread log',
        ],
        ['thread list', { threads: [{ title: 'Check', state: 'working' }] }, 'Listed 1 thread'],
        [
            'chat read cht_1',
            { chatId: 'cht_1', title: 'Design', messages: [{ role: 'user', text: 'Hello' }] },
            'Read chat',
        ],
        ['chat find cht_1 Hello', { chatId: 'cht_1', matches: [{ excerpt: 'Hello there' }] }, 'Searched chat'],
        ['chat field cht_1 --item i --field /text', { field: '/text', text: 'Hello' }, 'Read chat field'],
        ['chat search --query Design', { chats: [{ title: 'Design', state: 'idle' }] }, 'Found 1 chat'],
        ['chat tell cht_1 Hello', { delivery: 'queued' }, 'Queued chat message'],
        ['workflow status wfr_1', { runId: 'wfr_1', name: 'Review', state: 'running' }, 'Read workflow status'],
        [
            'workflow history wfr_1',
            { runId: 'wfr_1', calls: [{ label: 'Review', state: 'running' }] },
            'Read workflow history',
        ],
        ['workflow list', { runs: [{ name: 'Review', state: 'running' }] }, 'Listed 1 workflow'],
        [
            'memory list',
            {
                space: [{ scope: 'space', name: 'payments-freeze', type: 'project', description: 'Payments frozen' }],
                personal: [],
            },
            'Listed memory',
        ],
        [
            'memory read payments-freeze',
            {
                note: {
                    ...{ scope: 'space', name: 'payments-freeze', type: 'project', description: 'Payments frozen' },
                    body: 'No deploys',
                },
            },
            'Read memory note',
        ],
        [
            'memory write payments-freeze --body-file -',
            { created: { scope: 'space', name: 'payments-freeze', type: 'project', description: 'Payments frozen' } },
            'Saved memory note',
        ],
        [
            'memory write payments-freeze --description Later',
            { updated: { scope: 'space', name: 'payments-freeze', type: 'project', description: 'Payments frozen' } },
            'Updated memory note',
        ],
        [
            'memory delete payments-freeze',
            { deleted: { scope: 'space', name: 'payments-freeze' } },
            'Deleted memory note',
        ],
    ])('recognizes %s', (command, output, label) => {
        expect(
            clowdyActivity('exec_command', { cmd: `clowdy ${command}` }, JSON.stringify(output), 'done')?.before
        ).toBe(label);
    });
    it('shows the body a memory write saved, from its heredoc', () => {
        const note = { scope: 'space', name: 'payments-freeze', type: 'project', description: 'Payments frozen' };
        const result = clowdyActivity(
            'Bash',
            {
                command:
                    "clowdy memory write payments-freeze --type project --description 'Payments frozen' --body-file - <<'EOF'\nNo deploys until the audit ends\nEOF",
            },
            JSON.stringify({ created: note }),
            'done'
        );
        expect(result?.before).toBe('Saved memory note');
        expect(result?.after).toBe('payments-freeze');
        expect(result?.details).toContain('No deploys until the audit ends');
    });
    it('keeps a task read from losing its places, references, workers and comments', () => {
        const result = clowdyActivity(
            'Bash',
            { command: 'clowdy task get CLO-12' },
            JSON.stringify({
                task: {
                    id: 'tsk_1',
                    key: 'CLO-12',
                    title: 'Fix login',
                    description: 'Keep the redirect',
                    status: 'In progress',
                    category: 'active',
                    references: ['.briefback/clowdy-cli-presentation/plan.md'],
                    locations: [
                        { id: 'loc_1', path: '/work/clowdy', chatId: 'cht_1', prUrl: 'https://example.com/pr/1' },
                    ],
                    activeRuns: [{ runId: 'run_1', name: 'Orchestrator', role: 'orchestrator', status: 'running' }],
                    children: [{ key: 'CLO-13', title: 'Tests', status: 'To do' }],
                    childrenTotal: 2,
                    descendants: { todo: 2 },
                    commentCount: 4,
                    latestComments: [
                        {
                            id: 'cmt_1',
                            author: 'agent',
                            createdAt: '2026-12-01T00:00:00Z',
                            body: 'Checked the redirect',
                        },
                    ],
                    createdBy: 'agent',
                    createdAt: '2026-12-01T00:00:00Z',
                    updatedAt: '2026-12-01T01:00:00Z',
                },
            }),
            'done'
        );
        expect(result?.details).toContain('Keep the redirect');
        expect(result?.details).toContain('/work/clowdy');
        expect(result?.details).toContain('https://example.com/pr/1');
        expect(result?.details).toContain('.briefback/clowdy-cli-presentation/plan.md');
        expect(result?.details).toContain('Orchestrator — orchestrator — running');
        expect(result?.details).toContain('Children total: 2');
        expect(result?.details).toContain('Below: todo 2');
        expect(result?.details).toContain('Checked the redirect');
        expect(result?.details).toContain('Comments: 4');
    });

    it('keeps location paths in details without showing internal ids', () => {
        const added = clowdyActivity(
            'Bash',
            { command: 'clowdy task location-add CLO-12 --chat-id cht_1 --path /work/clowdy' },
            JSON.stringify({
                task: { key: 'CLO-12', title: 'Fix' },
                location: { path: '/work/clowdy', chatId: 'cht_1' },
            }),
            'done'
        );
        expect(added).toMatchObject({
            before: 'Added task location',
            task: 'CLO-12',
            details: 'Location: /work/clowdy',
        });
        const removed = clowdyActivity(
            'Bash',
            { command: 'clowdy task location-remove CLO-12 loc_1' },
            JSON.stringify({ task: { key: 'CLO-12', title: 'Fix' } }),
            'done'
        );
        expect(removed).toMatchObject({ before: 'Removed task location', task: 'CLO-12' });
        expect(removed?.after).toBeUndefined();
    });

    it('shows the new task when an update changes more than its status', () => {
        const result = clowdyActivity(
            'Bash',
            { command: 'clowdy task update CLO-12 --description "Keep the redirect"' },
            JSON.stringify({
                task: { key: 'CLO-12', title: 'Fix login', description: 'Keep the redirect', status: 'In progress' },
            }),
            'done'
        );
        expect(result?.before).toBe('Updated task');
        expect(result?.details).toContain('Keep the redirect');
        expect(result?.after).toBeUndefined();
    });

    it('does not report a status the result does not have', () => {
        const result = clowdyActivity(
            'Bash',
            { command: 'clowdy task update CLO-12 --status Done' },
            JSON.stringify({ task: { key: 'CLO-12', title: 'Fix login', status: 'In progress' } }),
            'done'
        );
        expect(result?.before).toBe('Updated task');
        expect(result?.after ?? '').not.toContain('Done');
        expect(result?.details).toContain('In progress');
    });

    it('recognizes an argument vector and keeps shell text inside one argument', () => {
        const vector = clowdyActivity(
            'exec_command',
            { command: ['/usr/local/bin/clowdy', 'task', 'get', 'CLO-12'] },
            JSON.stringify({ task: { key: 'CLO-12', title: 'Fix login' } }),
            'done'
        );
        expect(vector?.before).toBe('Read task');
        const quoted = clowdyActivity(
            'Bash',
            { command: 'clowdy task comment CLO-12 "a && b"' },
            JSON.stringify({ comment: { body: 'a && b' }, total: 1 }),
            'done'
        );
        expect(quoted?.after).toBe('a && b');
    });

    it('keeps unsafe commands and partial results in shell activity and displays returned comments', () => {
        const cases = [
            'clowdy task get CLO-12 && clowdy task list',
            "clowdy task comment CLO-12 --body-file - <<'EOF'\nhello\nEOF",
            'clowdy task comment CLO-12 --body-file ./note.md',
            'clowdy task update CLO-12 --status Done',
        ];
        expect(
            clowdyActivity('Bash', { command: cases[0] }, '{"task":{"key":"CLO-12","title":"Fix"}}', 'done')
        ).toBeUndefined();
        expect(clowdyActivity('Bash', { command: cases[1] }, '{"comment":{"body":"hello"}}', 'done')?.after).toBe(
            'hello'
        );
        expect(clowdyActivity('Bash', { command: cases[2] }, '{"comment":{"body":"hello"}}', 'done')?.after).toBe(
            'hello'
        );
        expect(clowdyActivity('Bash', { command: cases[3] }, '{"task":', 'done')).toBeUndefined();
        expect(
            clowdyActivity('Bash', { command: cases[3] }, '{"task":{"key":"CLO-12","status":"Done"}}', 'running')
        ).toBeUndefined();
    });

    it('reads a JSON envelope and keeps a workflow note, script path and empty phase list', () => {
        const wrapped = clowdyActivity(
            'Bash',
            { command: 'clowdy task get CLO-12 --json' },
            JSON.stringify({ ok: true, result: { task: { key: 'CLO-12', title: 'Fix login' } } }),
            'done'
        );
        expect(wrapped?.before).toBe('Read task');
        const started = clowdyActivity(
            'shell',
            { command: 'clowdy workflow run --name review' },
            JSON.stringify({ runId: 'wfr_ABC123', state: 'running', note: 'Do not poll' }),
            'done'
        );
        expect(started?.before).toBe('Started workflow');
        expect(started?.details).toContain('Do not poll');
        const status = clowdyActivity(
            'Bash',
            { command: 'clowdy workflow status wfr_ABC123' },
            JSON.stringify({
                runId: 'wfr_ABC123',
                name: 'Review',
                description: 'Check the desktop',
                state: 'running',
                phase: 'Review',
                phases: [],
                notice: 'pending',
                calls: {
                    total: 3,
                    queued: 1,
                    running: 1,
                    succeeded: 1,
                    failed: 0,
                    cancelled: 0,
                    interrupted: 0,
                    live: 2,
                    replayed: 0,
                },
                logLines: 4,
            }),
            'done'
        );
        expect(status?.details).toContain('Check the desktop');
        expect(status?.details).toContain('Notice: pending');
        expect(status?.details).toContain('total 3');
        expect(status?.details).not.toContain('No results');
        const path = clowdyActivity(
            'Bash',
            { command: 'clowdy workflow run --name review --scriptPath scripts/review.js' },
            JSON.stringify({ runId: 'wfr_ABC123', state: 'queued', note: 'Do not poll' }),
            'done'
        );
        expect(path?.details).toContain('scripts/review.js');
        expect(path?.before).toBe('Queued workflow');
    });

    it('shows archived cancellations, replayed calls and an unfinished chat message', () => {
        const archived = clowdyActivity(
            'Bash',
            { command: 'clowdy task archive CLO-12 --cancel' },
            JSON.stringify({ archived: ['CLO-12', 'CLO-13'], canceled: ['CLO-13'] }),
            'done'
        );
        expect(archived?.details).toContain('CLO-12');
        expect(archived?.details).toContain('Canceled: CLO-13');
        const history = clowdyActivity(
            'Bash',
            { command: 'clowdy workflow history wfr_ABC123' },
            JSON.stringify({
                runId: 'wfr_ABC123',
                calls: [
                    {
                        index: 2,
                        label: 'Review',
                        state: 'succeeded',
                        replayed: true,
                        attempts: 2,
                        chats: ['cht_9'],
                        preview: 'Looks good',
                    },
                ],
                total: 1,
            }),
            'done'
        );
        expect(history?.details).toContain('Replayed');
        expect(history?.details).toContain('cht_9');
        expect(history?.details).toContain('Looks good');
        const chat = clowdyActivity(
            'Bash',
            { command: 'clowdy chat read cht_1' },
            JSON.stringify({
                title: 'Design',
                messages: [
                    {
                        role: 'assistant',
                        text: 'Still writing',
                        done: false,
                        seq: 4,
                        at: Date.parse('2026-12-01T12:00:00Z'),
                    },
                ],
            }),
            'done'
        );
        expect(chat?.details).toContain('Incomplete');
        expect(chat?.details).toContain('Still writing');
        expect(chat?.details).not.toContain('#4');
    });

    it('preserves a failed JSON invocation as shell activity', () => {
        expect(
            clowdyActivity(
                'Bash',
                { command: 'clowdy task get CLO-12 --json' },
                '{"ok":false,"error":{"message":"Denied"}}',
                'done'
            )
        ).toBeUndefined();
    });
    it('keeps unrepresentable results and nested errors in the shell display', () => {
        const input = { command: ['clowdy', 'chat', 'read', 'cht_1'] };
        expect(
            clowdyActivity(
                'exec_command',
                input,
                JSON.stringify({ messages: [{ text: 'Hello', attachments: [] }] }),
                'done'
            )
        ).toBeUndefined();
        expect(
            clowdyActivity(
                'exec_command',
                input,
                JSON.stringify({ messages: [{ text: 'Hello', error: 'Denied' }] }),
                'done'
            )
        ).toBeUndefined();
    });

    it('does not attribute a task update to a different task', () => {
        expect(
            clowdyActivity(
                'shell',
                { command: 'clowdy task update CLO-12 --status Done' },
                JSON.stringify({ task: { key: 'CLO-13', title: 'Other', status: 'Done' } }),
                'done'
            )
        ).toBeUndefined();
    });
    it('recognizes file arguments but rejects compound or ambiguous heredocs', () => {
        expect(clowdyCommand('shell', { command: 'clowdy thread spawn --prompt-file ./prompt.md' })).toMatchObject({
            group: 'thread',
            operation: 'spawn',
            externalInput: true,
        });
        expect(
            clowdyCommand('shell', { command: "clowdy thread spawn --prompt-file - <<'EOF'\nHi\nEOF\necho unsafe" })
        ).toBeUndefined();
        expect(
            clowdyCommand('shell', { command: 'clowdy thread spawn --prompt-file - <<EOF\nHi\nEOF' })
        ).toBeUndefined();
        expect(
            clowdyCommand('shell', { command: "clowdy thread spawn --prompt-file - | cat <<'EOF'\nHi\nEOF" })
        ).toBeUndefined();
    });
    it('recognizes Codex shell wrappers and rejects compounds or expansion', () => {
        expect(
            clowdyActivity('exec_command', { command: "/bin/zsh -lc 'clowdy task list'" }, '{"tasks":[]}', 'done')
                ?.before
        ).toBe('Listed 0 tasks');
        expect(
            clowdyActivity(
                'exec_command',
                { command: '/bin/zsh -lc "clowdy git pr-attribution"' },
                '{"enabled":true}',
                'done'
            )?.before
        ).toBe('PR attribution enabled');
        expect(
            clowdyCommand('exec_command', { command: "/bin/zsh -lc 'clowdy task list && clowdy git pr-attribution'" })
        ).toBeUndefined();
        expect(clowdyCommand('exec_command', { command: '/bin/zsh -lc "clowdy task get $KEY"' })).toBeUndefined();
        expect(clowdyCommand('exec_command', { command: "/bin/zsh -lc 'clowdy task list" })).toBeUndefined();
    });

    it('recognizes the documented spawn heredoc inside a literal Codex shell wrapper', () => {
        const command = `/bin/zsh -lc 'clowdy thread spawn --title "Fix the login bug" --prompt-file - <<'\\''EOF'\\''\nReview the login flow\nEOF'`;
        expect(clowdyCommand('exec_command', { command })).toMatchObject({
            group: 'thread',
            operation: 'spawn',
            externalInput: true,
            args: ['--title', 'Fix the login bug', '--prompt-file', '-'],
        });
        expect(
            clowdyActivity('exec_command', { command }, '{"threadId":"cht_1","title":"Fix the login bug"}', 'done')
        ).toEqual({ before: 'Started thread', after: 'Fix the login bug', threadId: 'cht_1' });
    });

    it('rejects a wrapper that expands a heredoc before the inner shell runs', () => {
        const command = `/bin/zsh -lc "clowdy thread spawn --title Fix --prompt-file - <<'EOF'\n$(touch /tmp/not-run)\nEOF"`;
        expect(clowdyCommand('exec_command', { command })).toBeUndefined();
    });
    it('recognizes a quoted CLI environment variable in a Codex shell wrapper', () => {
        const command = `/bin/zsh -lc '"$CLOWDY_CLI" task list'`;
        expect(clowdyActivity('exec_command', { command }, '{"tasks":[]}', 'done')?.before).toBe('Listed 0 tasks');
    });

    it('recognizes an empty quoted heredoc without a file flag in a wrapper', () => {
        const command = `/bin/zsh -lc 'clowdy task list <<'\\''EOF'\\''\nEOF'`;
        expect(clowdyActivity('exec_command', { command }, '{"tasks":[]}', 'done')?.before).toBe('Listed 0 tasks');
    });

    it('keeps a nonzero Cursor exit as a failure even if output resembles a result', () => {
        expect(
            clowdyActivity(
                'Bash',
                { command: 'clowdy task list' },
                JSON.stringify({ exitCode: 1, stdout: '', stderr: 'Denied', tasks: [] }),
                'done'
            )
        ).toBeUndefined();
    });

    it('rejects shell operators hidden in an executable path', () => {
        expect(clowdyCommand('shell', { command: '/tmp/foo;echo/clowdy task list' })).toBeUndefined();
    });
});
