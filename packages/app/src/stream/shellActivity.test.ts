import * as m from '@clowdy/i18n/messages';
import { describe, expect, it } from 'vitest';

import { shellActivity, shellActivityLabel } from './shellActivity';
import { summarizeTools } from './toolGroups';

describe('shell command activity', () => {
    it.each([
        [{ cmd: "rg -n 'tasks:|taskKeys|task link|worktree' packages" }, { kind: 'search', numberedMatches: true }],
        [{ cmd: "rg -n '\\bhello' src" }, { kind: 'search', numberedMatches: true }],
        [{ cmd: 'rg --files -g "*.tsx"' }, { kind: 'find' }],
        [{ cmd: 'rg -e --files src' }, { kind: 'search' }],
        [
            { command: ['/bin/zsh', '-lc', "sed -n '475,555p' 'src/a b.ts'"] },
            { kind: 'read', target: 'src/a b.ts:475-555' },
        ],
        [
            { cmd: '/bin/zsh -lc "sed -n \'475,555p\' apps/daemon/src/run.ts"' },
            { kind: 'read', target: 'apps/daemon/src/run.ts:475-555' },
        ],
        [{ cmd: 'zed src/chat.ts:42' }, { kind: 'editor', target: 'src/chat.ts:42' }],
        [{ cmd: 'bun test test/autopilot.test.ts -t "active run"' }, { kind: 'test' }],
        [{ cmd: 'bun run test' }, { kind: 'test' }],
        [{ cmd: 'bun run bundle node_modules/.candidate' }, { kind: 'build' }],
        [{ cmd: 'bun x biome check apps/daemon/src/runs/tools.ts' }, { kind: 'lint' }],
        [{ cmd: 'wc -c packages/system-skills/skills/orchestrate/SKILL.md' }, { kind: 'count' }],
        [{ cmd: 'rtk bypass git diff --check' }, { kind: 'git-check', gitIcon: 'diff' }],
        [{ command: ['git', 'status'] }, { kind: 'git', gitIcon: 'status' }],
        [{ cmd: 'git diff -- --check' }, { kind: 'git-patch', gitIcon: 'diff' }],
    ])('describes %j', (input, action) => {
        expect(shellActivity('exec_command', input)).toMatchObject({ actions: [action] });
    });

    it('keeps both actions and their operators in the order of one shell call', () => {
        expect(
            shellActivity('Bash', {
                command: "git diff --stat; tail -13 README.md &&\n  rg -n 'a;b|c&&d' src | head -n 4;",
            })
        ).toMatchObject({
            actions: [
                { kind: 'git-stat', after: ';' },
                { kind: 'read', paths: ['README.md'], after: '&&' },
                { kind: 'search', target: 'a;b|c&&d — src', after: '|' },
                { kind: 'lines', title: m.desktop_shell_first_lines({ count: '4' }) },
            ],
        });
    });

    it('preserves an unrecognized step alongside the recognized actions', () => {
        expect(shellActivity('Bash', { command: 'git diff --check || echo failed' })).toMatchObject({
            actions: [
                { kind: 'git-check', after: '||' },
                { kind: 'command', title: 'echo' },
            ],
        });
    });

    it('keeps repeated searches distinct across a pipeline or fallback', () => {
        const activity = shellActivity('Bash', {
            command: 'rg first src; rg second src; rg third src | rg fourth || rg fallback src; rg last src',
        });
        const search = m.desktop_shell_search_code();
        expect(activity && shellActivityLabel(activity)).toBe(
            `${m.desktop_shell_repeated({ action: search, count: 2 })}; ${search} | ${search} || ${search}; ${search}`
        );
    });

    it.each([
        'git diff > patch.diff',
        'git diff --stat; echo "$VALUE"',
        'git diff; echo $(rg -n query src)',
        'git diff & tail -13 README.md',
        'if test -f README.md; then echo found; git status; fi',
        'git diff |& tail -13 README.md',
        "rg -n 'unfinished",
        'sed -i s/before/after/ src/a.ts',
        'rg --version',
        'echo hello; whoami',
    ])('leaves %s to the command fallback', cmd => {
        expect(shellActivity('exec_command', { cmd })).toBeUndefined();
    });

    it('counts individual searches and reads while a compound remains one command', () => {
        const calls = ["rg -n 'query' src", "sed -n '2,4p' app.ts", 'git diff --stat; head README.md'].map(
            (command, index) => ({
                kind: 'tool' as const,
                name: 'Bash',
                state: 'done' as const,
                toolCallId: String(index),
                input: { command },
            })
        );
        const explored = m.desktop_conversation_explored_parts({
            parts: [
                m.desktop_conversation_group_count_file({ count: 1 }),
                m.desktop_conversation_group_count_search({ count: 1 }),
            ].join(', '),
        });
        const run = m.desktop_conversation_group_run_commands({ count: 1 });
        expect(summarizeTools(calls)).toBe(`${explored[0].toUpperCase()}${explored.slice(1)}, ${run}`);
    });
});
