import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CHAT_TITLE_MESSAGE_LIMIT, chatTitlePrompt, cleanChatTitle } from '../src/providers/chatTitle';
import { TextGeneration } from '../src/providers/generate';
import { FIRST_MESSAGE_START } from '../src/runs/prompts';
import { cleanTempDirs, latch, ScriptEngine, startHarness, tempDir, testAgents, testConfig, waitFor } from './helpers';

import type { AgentEngine } from '../src/engine/types';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** The stand-in programs are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withStandIn = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const FIRST = 'Fix the login redirect on the settings page';

/**
 * What an ACP session does for a turn: the agent may give a title during it (each one goes to the runtime, which may refuse it), and when none was taken the runtime is told the wait is
 * over, as the engine does at the end of the turn and of the seconds a late title may take. `gate` holds the turn until it is released.
 */
const turnOf = (titles: string[] = [], gate?: { wait(signal?: AbortSignal): Promise<void> }): Script =>
    async function* ({ number, options }) {
        yield { type: 'session', sessionId: `s${number}` };
        await gate?.wait(options.signal);

        if (options.title && 'onTitle' in options.title) {
            const { onTitle, onSettled } = options.title;

            if (!titles.some(title => onTitle(title))) onSettled?.();
        }

        yield { type: 'done', result: 'ok' };
    };

/** A turn whose agent gives no title. */
const silent = turnOf();

/**
 * A stand-in `claude`, `codex` or `cursor-agent`: it prints what `answer` holds and records how it was called (its arguments, its standard input, the folder it ran in and what that
 * folder held, the names of the variables it got).
 */
function standIn(name: 'claude' | 'codex' | 'cursor-agent') {
    const dir = tempDir('chat-title-stand-in');
    const program = join(dir, name);
    const file = (item: string) => join(dir, item);

    writeFileSync(
        program,
        [
            '#!/bin/sh',
            'PATH=/usr/bin:/bin',
            `dir='${dir}'`,
            `if [ "$1" = "--version" ]; then echo "9.9.9"; exit 0; fi`,
            'echo run >> "$dir/count"',
            ': > "$dir/argv"',
            'for arg in "$@"; do printf \'%s\\n\' "$arg" >> "$dir/argv"; done',
            'cat > "$dir/stdin"',
            'pwd -P > "$dir/cwd"',
            'ls -A | wc -l | tr -d " " > "$dir/cwd-entries"',
            'env | cut -d= -f1 > "$dir/env-names"',
            'if [ -f "$dir/sleep" ]; then sleep "$(cat "$dir/sleep")"; fi',
            'cat "$dir/answer"',
            'exit "$(cat "$dir/exit" 2>/dev/null || echo 0)"',
        ].join('\n')
    );
    chmodSync(program, 0o755);

    const write = (item: string, text: string) => writeFileSync(file(item), text);

    return {
        dir,
        program,
        /** What the program answers with the title `text`, in the form the agent prints it. */
        title(text: string) {
            write(
                'answer',
                name === 'codex'
                    ? [
                          { type: 'turn.started' },
                          { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } },
                          { type: 'turn.completed' },
                      ]
                          .map(event => JSON.stringify(event))
                          .join('\n')
                    : JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text })
            );
        },
        say: (text: string) => write('answer', text),
        exit: (code: number) => write('exit', String(code)),
        sleep: (seconds: number) => write('sleep', String(seconds)),
        get runs() {
            return existsSync(file('count')) ? readFileSync(file('count'), 'utf8').trim().split('\n').length : 0;
        },
        read: (item: string) => readFileSync(file(item), 'utf8'),
    };
}

/**
 * A daemon whose chats of `cursor`, `claude` and `codex` go to one script engine, and whose `claude`, `codex` and Cursor programs are stand-ins. `cursor` stands for an agent that does not
 * name chats; `claude` and `codex` for agents that do.
 */
async function setup(script: Script = silent, options: { timeoutMs?: number } = {}) {
    const engine = new ScriptEngine(script);
    const engines = new Map<string, AgentEngine>([
        ['fake', engine],
        ['claude', engine],
        ['codex', engine],
        ['cursor', engine],
    ]);
    const config = testConfig();
    const agents = testAgents(config);
    const programs = { claude: standIn('claude'), codex: standIn('codex'), cursor: standIn('cursor-agent') };
    const textGeneration =
        options.timeoutMs === undefined
            ? undefined
            : new TextGeneration({
                  target: id => agents.probeTarget(id),
                  dataDir: config.dataDir,
                  timeoutMs: options.timeoutMs,
              });
    const h = await startHarness(config, { engines, agents, textGeneration });

    harnesses.push(h);

    for (const [id, program] of Object.entries(programs)) {
        program.title(`Title from ${id}`);
        h.ok('agent.update', { id, path: program.program });
    }

    return { h, engine, programs, project: h.openRepo(), config };
}

const titleOf = (h: Harness, chatId: string): string =>
    (h.store.db.query('SELECT title FROM chats WHERE id = ?').get(chatId) as { title: string }).title;

describe('the text a title is written from', () => {
    test('is the first message between tags, cut, with the names of the files and never what is in them', () => {
        expect(chatTitlePrompt('  Fix the login redirect  ')).toBe('<message>\nFix the login redirect\n</message>');
        expect(chatTitlePrompt('Fix this', ['a.png', 'log.txt'])).toBe(
            '<message>\nFix this\nAttached files: a.png, log.txt\n</message>'
        );

        const long = chatTitlePrompt('é'.repeat(5000));

        expect(long).toBe(`<message>\n${'é'.repeat(CHAT_TITLE_MESSAGE_LIMIT)}\n</message>`);
        // A character made of two code units is cut whole, never in half.
        expect(chatTitlePrompt('😀'.repeat(3000))).toBe(
            `<message>\n${'😀'.repeat(CHAT_TITLE_MESSAGE_LIMIT)}\n</message>`
        );
    });

    test('is turned into a title with the quotes and the period taken off', () => {
        expect(cleanChatTitle('Fix login redirect on settings')).toBe('Fix login redirect on settings');
        expect(cleanChatTitle('"Fix login redirect."')).toBe('Fix login redirect');
        expect(cleanChatTitle('«Исправить редирект после входа».\n\nExplanation of the choice')).toBe(
            'Исправить редирект после входа'
        );
        expect(cleanChatTitle('\n  **Fix the redirect**  \n')).toBe('Fix the redirect');
        // A colon or a comma where the model stopped, and a line that is no title at all.
        expect(cleanChatTitle('Отличия cookie и localStorage в браузере: \n\n\n\nКука')).toBe(
            'Отличия cookie и localStorage в браузере'
        );
        expect(cleanChatTitle(`${'word '.repeat(40)}\nshort`)).toBeUndefined();
        expect(cleanChatTitle('')).toBeUndefined();
        expect(cleanChatTitle('  \n "" \n')).toBeUndefined();
    });
});

withStandIn('a chat with a provider chosen to write titles', () => {
    test('is titled from the first message alone, once, by a run with no tools in an empty folder', async () => {
        const { h, engine, programs, project } = await setup();

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });
        programs.claude.title('"Fix login redirect on settings."');

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        // The first words are the name until the writer answers.
        expect(titleOf(h, chat.id)).toBe(FIRST);
        await waitFor(() => titleOf(h, chat.id) === 'Fix login redirect on settings', 'the generated title');
        await waitFor(() => engine.closed === 1, 'the turn to end');

        expect(programs.claude.runs).toBe(1);
        expect(programs.codex.runs).toBe(0);
        expect(programs.cursor.runs).toBe(0);

        // It was given the person's message and nothing of Clowdy's: not the entry line, not the system prompt, not the folder of the project.
        const given = programs.claude.read('stdin');

        expect(given).toBe(`<message>\n${FIRST}\n</message>`);
        expect(given).not.toContain(FIRST_MESSAGE_START);
        expect(engine.turns[0].prompt).toContain(FIRST_MESSAGE_START);
        expect(engine.turns[0].prompt).toContain(FIRST);
        expect(given).not.toContain(project.path);

        // No tools, no session, none of the person's configuration, an empty folder of its own that is gone.
        const argv = programs.claude.read('argv').trimEnd().split('\n');

        expect(argv).toContain('--no-session-persistence');
        expect(argv.slice(argv.indexOf('--tools'), argv.indexOf('--tools') + 2)).toEqual(['--tools', '']);
        expect(argv[argv.indexOf('--system-prompt') + 1]).toContain('3 to 7 words in the language of the message');
        expect(argv[argv.indexOf('--system-prompt') + 1]).toContain('without quotes and without a period');
        expect(programs.claude.read('cwd-entries').trim()).toBe('0');
        expect(existsSync(programs.claude.read('cwd').trim())).toBe(false);
        expect(programs.claude.read('cwd').trim()).not.toContain(project.path);

        // A later message names nothing again: the chat has a title of its own now.
        h.ok('chat.send', { chatId: chat.id, text: 'And the logout button too' });
        await waitFor(() => engine.closed === 2, 'the second turn to end');
        expect(programs.claude.runs).toBe(1);
        expect(titleOf(h, chat.id)).toBe('Fix login redirect on settings');
    });

    test('is titled in the language of the message by Codex or Cursor as well, through the same machinery', async () => {
        const { h, engine, programs, project } = await setup();
        const text = 'Исправь редирект после входа на странице настроек';

        h.ok('agents.setChatTitleProvider', { provider: 'codex' });
        programs.codex.title('Исправить редирект после входа');

        const first = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat;

        h.ok('chat.send', { chatId: first.id, text });
        await waitFor(() => titleOf(h, first.id) === 'Исправить редирект после входа', "Codex's title");
        expect(programs.codex.read('stdin')).toBe(`<message>\n${text}\n</message>`);
        expect(programs.codex.read('argv')).toContain('--ephemeral');
        expect(programs.codex.read('argv')).toContain(join(h.config.dataDir, 'codex-chat-title-instructions.md'));
        expect(readFileSync(join(h.config.dataDir, 'codex-chat-title-instructions.md'), 'utf8')).toContain(
            'You write titles for chats'
        );
        // The commit message instructions are another file, which a title does not write.
        expect(existsSync(join(h.config.dataDir, 'codex-commit-message-instructions.md'))).toBe(false);

        h.ok('agents.setChatTitleProvider', { provider: 'cursor' });
        programs.cursor.title('Fix login redirect');

        const second = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat;

        h.ok('chat.send', { chatId: second.id, text: FIRST });
        await waitFor(() => titleOf(h, second.id) === 'Fix login redirect', "Cursor's title");
        // Cursor has no system prompt of its own: the instructions are the first lines of what it is given, and the message follows between its tags.
        expect(programs.cursor.read('stdin')).toContain('You write titles for chats');
        expect(programs.cursor.read('stdin')).toContain(`<message>\n${FIRST}\n</message>`);
        expect(programs.cursor.read('stdin')).not.toContain(FIRST_MESSAGE_START);
        expect(programs.cursor.read('cwd-entries').trim()).toBe('0');
        await waitFor(() => engine.closed === 2, 'both turns to end');
    });

    test('is given the names of the files attached to the first message, never their content', async () => {
        const { h, programs, project } = await setup();

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });

        const upload = await h.fetch(`/v1/projects/${project.id}/attachments?name=notes.txt`, {
            method: 'POST',
            body: 'SECRET CONTENT OF THE FILE',
        });
        const file = (await upload.json()) as { id: string };
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST, attachmentIds: [file.id] });
        await waitFor(() => titleOf(h, chat.id) === 'Title from claude', 'the generated title');

        const given = programs.claude.read('stdin');

        expect(given).toBe(`<message>\n${FIRST}\nAttached files: notes.txt\n</message>`);
        expect(given).not.toContain('SECRET');
    });

    test('is never renamed over a name the person gave it while the writer was still at work', async () => {
        const { h, engine, programs, project } = await setup();

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });
        programs.claude.sleep(1);

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => programs.claude.runs === 1, 'the writer to start');
        h.ok('chat.rename', { chatId: chat.id, title: 'My own name' });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        // The writer answers after the rename (it slept a second), and is not taken.
        await new Promise(resolve => setTimeout(resolve, 1500));
        expect(titleOf(h, chat.id)).toBe('My own name');
    });

    test('keeps the first words, with one warning that never says what the message was, when the writer fails', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const { h, engine, programs, project } = await setup();

            h.ok('agents.setChatTitleProvider', { provider: 'claude' });
            programs.claude.exit(1);

            const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

            h.ok('chat.send', { chatId: chat.id, text: FIRST });
            await waitFor(() => engine.closed === 1, 'the turn to end');
            await waitFor(() => warn.mock.calls.length > 0, 'the warning');
            expect(titleOf(h, chat.id)).toBe(FIRST);

            // Not asked again on a later turn, though the chat still has the first words.
            h.ok('chat.send', { chatId: chat.id, text: 'And the logout button too' });
            await waitFor(() => engine.closed === 2, 'the second turn to end');
            expect(programs.claude.runs).toBe(1);
            expect(titleOf(h, chat.id)).toBe(FIRST);

            const lines = warn.mock.calls.map(call => call.join(' '));

            expect(lines).toHaveLength(1);
            expect(lines[0]).toContain('claude did not write a chat title');
            expect(lines[0]).not.toContain(FIRST);
            expect(lines[0]).not.toContain('logout');
        } finally {
            warn.mockRestore();
        }
    });

    test('keeps the first words for an answer with no words, and for a writer that is too slow', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const { h, engine, programs, project } = await setup(silent, { timeoutMs: 400 });

            h.ok('agents.setChatTitleProvider', { provider: 'claude' });
            programs.claude.title('  \n');

            const empty = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat;

            h.ok('chat.send', { chatId: empty.id, text: FIRST });
            await waitFor(() => warn.mock.calls.length === 1, 'the warning for the empty answer');
            expect(titleOf(h, empty.id)).toBe(FIRST);

            programs.claude.title('Too late');
            programs.claude.sleep(3);

            const slow = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat;

            h.ok('chat.send', { chatId: slow.id, text: 'Another request' });
            await waitFor(() => warn.mock.calls.length === 2, 'the warning for the slow writer');
            expect(titleOf(h, slow.id)).toBe('Another request');
            expect(warn.mock.calls.map(call => call.join(' ')).join('\n')).toContain('timed_out');
            await waitFor(() => engine.closed === 2, 'both turns to end');
        } finally {
            warn.mockRestore();
        }
    });

    test('is the first words when no provider is chosen, and nothing leaves the chat', async () => {
        const { h, engine, programs, project } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(titleOf(h, chat.id)).toBe(FIRST);
        expect([programs.claude.runs, programs.codex.runs, programs.cursor.runs]).toEqual([0, 0, 0]);
    });

    test('is not asked at the start of the run, only when the first turn is over', async () => {
        const gate = latch();
        const { h, engine, programs, project } = await setup(turnOf([], gate));

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.turns.length === 1, 'the turn to start');
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(programs.claude.runs).toBe(0);
        expect(titleOf(h, chat.id)).toBe(FIRST);

        gate.release();
        await waitFor(() => titleOf(h, chat.id) === 'Title from claude', 'the generated title');
        expect(programs.claude.runs).toBe(1);
    });

    test('uses the title an agent gave, and does not ask for a chat that got one', async () => {
        const { h, engine, programs, project } = await setup(turnOf(["The agent's own title"]));

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });

        for (const agent of ['claude', 'codex', 'cursor']) {
            const { chat } = h.ok('chat.create', { projectId: project.id, engine: agent });

            h.ok('chat.send', { chatId: chat.id, text: FIRST });
            await waitFor(() => titleOf(h, chat.id) === "The agent's own title", `the title of ${agent}`);
        }

        await waitFor(() => engine.closed === 3, 'the turns to end');
        expect([programs.claude.runs, programs.codex.runs, programs.cursor.runs]).toEqual([0, 0, 0]);
    });

    test('asks when the agent gave only titles that were refused: the echo of the message, and one that names Clowdy', async () => {
        const polluted = ['Clowdy Desktop App Orchestrator Setup', 'Follow clowdy:orchestrate. Fix the login'];
        const { h, engine, programs, project } = await setup(turnOf(polluted));

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });
        programs.claude.title('Fix login redirect');

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'codex' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => titleOf(h, chat.id) === 'Fix login redirect', 'the generated title');
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(programs.claude.runs).toBe(1);
    });

    test('asks once for a chat of the chosen provider itself that is still unnamed, and once for any agent', async () => {
        const { h, engine, programs, project } = await setup();

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });
        programs.claude.title('Fix login redirect on settings');

        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => titleOf(h, chat.id) === 'Fix login redirect on settings', 'the generated title');
        expect(programs.claude.read('stdin')).toBe(`<message>\n${FIRST}\n</message>`);

        h.ok('chat.send', { chatId: chat.id, text: 'And the logout button too' });
        await waitFor(() => engine.closed === 2, 'the second turn to end');
        expect(programs.claude.runs).toBe(1);
    });

    test('is not asked for a chat that a task named, or one the person renamed before the first turn was over', async () => {
        const gate = latch();
        const { h, engine, programs, project } = await setup(turnOf([], gate));

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });

        const { id: taskId } = h.ok('task.create', { projectId: project.id, title: 'Fix it' }).task;
        const named = h.ok('task.start', { taskId, engine: 'cursor' });
        const renamed = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat;

        h.ok('chat.send', { chatId: renamed.id, text: FIRST });
        await waitFor(() => engine.turns.length === 2, 'both turns to start');
        h.ok('chat.rename', { chatId: renamed.id, title: 'My own name' });
        gate.release();
        await waitFor(() => engine.closed === 2, 'both turns to end');
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(titleOf(h, named.chatId)).toBe('Fix it');
        expect(titleOf(h, renamed.id)).toBe('My own name');
        expect(programs.claude.runs).toBe(0);
    });

    test('is told, once the chat has a name, to keep it; and listens while the chat has the first words', async () => {
        const { h, engine, project } = await setup();

        h.ok('agents.setChatTitleProvider', { provider: 'claude' });

        const cursorChat = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat;

        h.ok('chat.send', { chatId: cursorChat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the first turn to end');
        await waitFor(() => titleOf(h, cursorChat.id) === 'Title from claude', 'the generated title');
        h.ok('chat.send', { chatId: cursorChat.id, text: 'One more thing' });
        await waitFor(() => engine.closed === 2, 'the second turn to end');

        expect(engine.turns[0].title).toMatchObject({ onTitle: expect.any(Function) });
        expect(engine.turns[1].title).toEqual({ keep: 'Title from claude' });
    });
});

describe('the chat title provider setting', () => {
    test('is saved by the daemon and kept across a restart, and only a provider with a title recipe can be chosen', async () => {
        const { h } = await setup();
        const chosen = async (harness: Harness) =>
            ((await (await harness.fetch('/v1/agents')).json()) as { id: string; chatTitles?: { selected: boolean } }[])
                .filter(agent => agent.chatTitles?.selected)
                .map(agent => agent.id);

        expect(await chosen(h)).toEqual([]);

        h.ok('agents.setChatTitleProvider', { provider: 'cursor' });
        expect(await chosen(h)).toEqual(['cursor']);

        for (const provider of ['antigravity', 'kimi', 'nobody']) {
            const result = h.send('agents.setChatTitleProvider', { provider });

            expect(result).toMatchObject({ ok: false, error: { code: 'invalid' } });
        }

        expect(await chosen(h)).toEqual(['cursor']);

        // The stored choice is in `agents.json`, which the next daemon reads.
        expect(JSON.parse(readFileSync(join(h.config.dataDir, 'agents.json'), 'utf8')).chatTitleProvider).toBe(
            'cursor'
        );
        await h.stop();

        const restarted = await startHarness(h.config, { agents: testAgents(h.config) });

        harnesses.push(restarted);
        expect(await chosen(restarted)).toEqual(['cursor']);

        restarted.ok('agents.setChatTitleProvider', { provider: null });
        expect(await chosen(restarted)).toEqual([]);
    });

    test('is not a switch of any card, and an old stored chat titles switch of an agent is ignored', async () => {
        const config = testConfig();
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);

        try {
            const first = await startHarness(config, { agents: testAgents(config) });

            first.ok('agent.update', { id: 'claude', settings: { memory: true } });
            await first.stop();

            const stored = JSON.parse(readFileSync(join(config.dataDir, 'agents.json'), 'utf8'));

            stored.overrides.claude.settings.chatTitle = false;
            stored.overrides.codex = { settings: { chatTitle: true } };
            writeFileSync(join(config.dataDir, 'agents.json'), JSON.stringify(stored));

            const h = await startHarness(config, { agents: testAgents(config) });

            harnesses.push(h);

            const agents = (await (await h.fetch('/v1/agents')).json()) as {
                id: string;
                settings?: { id: string; label: string }[];
            }[];

            for (const agent of agents) {
                expect(agent.settings?.map(setting => setting.id) ?? []).not.toContain('chatTitle');
                expect(agent.settings?.map(setting => setting.label) ?? []).not.toContain('Chat titles');
            }

            expect(warn.mock.calls.filter(call => /chatTitle|agents\.json/.test(call.join(' ')))).toEqual([]);
            expect(h.send('agent.update', { id: 'claude', settings: { chatTitle: true } })).toMatchObject({
                ok: false,
            });
        } finally {
            warn.mockRestore();
        }
    });
});
