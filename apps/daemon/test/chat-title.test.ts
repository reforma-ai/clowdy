import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { firstWords, titleFrom } from '../src/domain/chats';
import { cleanTempDirs, latch, ScriptEngine, startHarness, waitFor } from './helpers';

import type { AgentEngine } from '../src/engine/types';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** A turn that ends at once, with an agent that gives no title. */
const silent: Script = async function* ({ number }) {
    yield { type: 'session', sessionId: `s${number}` };
    yield { type: 'done', result: 'ok' };
};

/** What an agent does that names its session: the message as the title first (Codex), then a name of its own. */
const naming = (title: string): Script =>
    async function* ({ number, options }) {
        yield { type: 'session', sessionId: `s${number}` };

        if (options.title && 'onTitle' in options.title) {
            options.title.onTitle(options.prompt.replace(/\s+/g, ' '));
            options.title.onTitle(title);
        }

        yield { type: 'done', result: 'ok' };
    };

/** Claude and Codex stand for agents that name chats well, Cursor for one that does not; every turn goes to the engine given. */
async function setup(script: Script) {
    const engine = new ScriptEngine(script);
    const engines = new Map<string, AgentEngine>([
        ['fake', engine],
        ['claude', engine],
        ['codex', engine],
        ['cursor', engine],
    ]);
    const h = await startHarness({}, { engines });

    harnesses.push(h);

    return { h, engine, project: h.openRepo() };
}

const titleOf = (h: Harness, chatId: string): string =>
    (h.store.db.query('SELECT title FROM chats WHERE id = ?').get(chatId) as { title: string }).title;

const FIRST = 'Fix the login form so that the button works';
const LINK = 'https://github.com/reforma-ai/briefback/pull/9';

describe('first-message titles', () => {
    test.each([
        [`${LINK}\n\nСделай ревью этого изменения`, 'Сделай ревью этого изменения'],
        [`${LINK} Review this change`, 'Review this change'],
        [`${LINK}\nhttps://example.com/issue/12\n\nCompare these changes\nMore details`, 'Compare these changes'],
        ['<https://example.com> www.example.org Compare these pages', 'Compare these pages'],
        [`${LINK}\nhttps://example.com`, LINK],
        [`Review ${LINK}\nMore details`, `Review ${LINK}`],
    ])('chooses the first meaningful line of %s', (text, expected) => {
        expect(firstWords({ text })).toBe(expected);
    });

    test('keeps the existing title length and attachment fallback', () => {
        expect(firstWords({ text: `${LINK}\n${'a'.repeat(70)}` })).toBe(`${'a'.repeat(59)}…`);
        expect(firstWords({ text: '', attachments: [{ name: 'screenshot.png' }] })).toBe('screenshot.png');
    });
});

describe('the title of a chat', () => {
    test('uses the request after a pasted URL immediately and lets the agent replace it later', async () => {
        const text = `${LINK}\n\nPlease review this change`;
        const script: Script = async function* (turn) {
            const title = turn.options.title;

            if (title && 'onTitle' in title) {
                expect(title.onTitle(LINK)).toBe(false);
                expect(title.onTitle(text.replace(/\s+/g, ' '))).toBe(false);
            }

            yield* naming('Review pull request')(turn);
        };
        const { h, engine, project } = await setup(script);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'codex' });

        h.ok('chat.send', { chatId: chat.id, text });
        expect(titleOf(h, chat.id)).toBe('Please review this change');
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(titleOf(h, chat.id)).toBe('Review pull request');
    });

    test('still accepts an agent title for a chat with an older URL-based fallback', async () => {
        const script: Script = async function* (turn) {
            yield* (turn.number === 1 ? silent : naming('Review pull request'))(turn);
        };
        const { h, engine, project } = await setup(script);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'codex' });

        h.ok('chat.send', { chatId: chat.id, text: `${LINK}\n\nPlease review this change` });
        await waitFor(() => engine.closed === 1, 'the first turn to end');
        // The database may already contain a title written by the old fallback.
        h.store.db.query('UPDATE chats SET title = ? WHERE id = ?').run(titleFrom(LINK), chat.id);
        h.ok('chat.send', { chatId: chat.id, text: 'What do you think?' });
        await waitFor(() => engine.closed === 2, 'the second turn to end');
        expect(titleOf(h, chat.id)).toBe('Review pull request');
    });

    test("is the first words of its first message until the agent names it, and then the agent's name", async () => {
        const { h, engine, project } = await setup(naming('Fix login form button'));
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        await waitFor(() => titleOf(h, chat.id) === 'Fix login form button', "the agent's title");

        // The person's app hears of the name as of any other change of the chat.
        const upserted = h
            .events()
            .map(event => event.data)
            .filter(data => data.type === 'chat.upserted' && data.chat.id === chat.id);

        expect(upserted.at(-1)).toMatchObject({ chat: { title: 'Fix login form button' } });
    });

    test('is never the message the agent gave back as its title', async () => {
        const echoOnly: Script = async function* ({ number, options }) {
            yield { type: 'session', sessionId: `s${number}` };

            if (options.title && 'onTitle' in options.title) {
                expect(options.title.onTitle(options.prompt.replace(/\s+/g, ' '))).toBe(false);
                expect(options.title.onTitle(`${options.prompt.replace(/\s+/g, ' ').slice(0, 59)}…`)).toBe(false);
                // The first message of the conversation, when this turn is a later one: with its entry line in the tag, and as it was written before the tag.
                expect(
                    options.title.onTitle(
                        '<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction> Something else the person said first'
                    )
                ).toBe(false);
                expect(options.title.onTitle('Follow clowdy:orchestrate. Something else the person said first')).toBe(
                    false
                );
            }

            yield { type: 'done', result: 'ok' };
        };
        const { h, engine, project } = await setup(echoOnly);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'codex' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(titleOf(h, chat.id)).toBe(FIRST);
    });

    test('stays the one the person gave it, when they renamed the chat before the agent named it', async () => {
        const named = latch();
        let taken: boolean | undefined;
        const lateNaming: Script = async function* ({ number, options }) {
            yield { type: 'session', sessionId: `s${number}` };
            await named.wait(options.signal);

            if (options.title && 'onTitle' in options.title) {
                taken = options.title.onTitle("Agent's name");
            }

            yield { type: 'done', result: 'ok' };
        };
        const { h, engine, project } = await setup(lateNaming);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'claude' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        h.ok('chat.rename', { chatId: chat.id, title: 'My own name' });
        named.release();
        await waitFor(() => taken !== undefined, 'the agent to give its title');
        expect(taken).toBe(false);
        expect(titleOf(h, chat.id)).toBe('My own name');
    });

    test("is the name of a chat's task when it was started from one, and its agent is told to keep that name", async () => {
        const { h, engine, project } = await setup(naming("Agent's name"));
        const { id: taskId } = h.ok('task.create', { projectId: project.id, title: 'Fix it' }).task;
        const { chatId } = h.ok('task.start', { taskId, engine: 'claude' });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(engine.turns[0].title).toEqual({ keep: 'Fix it' });
        expect(titleOf(h, chatId)).toBe('Fix it');
    });

    test('takes the title of any agent that gives one, Cursor as well as Claude Code', async () => {
        const { h, engine, project } = await setup(naming("Agent's name"));
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        // Nothing is switched per agent: an unnamed chat listens, and the agent is not told to keep anything.
        expect(engine.turns[0].title).toMatchObject({ onTitle: expect.any(Function) });
        expect(titleOf(h, chat.id)).toBe("Agent's name");
    });

    test("takes the first title that is not the message, the start of it, or made of Clowdy's own words", async () => {
        const preface =
            '<clowdy-system-instruction>\nYou are the orchestrator of a Clowdy chat. Follow clowdy:orchestrate.';
        const refused: string[] = [];
        const results: boolean[] = [];
        const hermesLike: Script = async function* ({ number, options }) {
            yield { type: 'session', sessionId: `s${number}` };

            if (options.title && 'onTitle' in options.title) {
                const { onTitle } = options.title;
                for (const title of [
                    // Hermes's first event: the first 48 characters of the message it was sent, with the tagged system prompt in front.
                    `${preface.slice(0, 47)}…`,
                    // The entry line, in the tag and as it was before the tag.
                    '<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>',
                    'Follow clowdy:orchestrate. Fix the login',
                    // Made from Clowdy's own words, whatever the case.
                    'Clowdy Desktop App Orchestrator Setup',
                    'orchestrate with CLOWDY tools',
                    'Run clowdy:orchestrate first',
                ]) {
                    refused.push(title);
                    results.push(onTitle(title));
                }

                results.push(onTitle('Fix login form button'));
            }

            yield { type: 'done', result: 'ok' };
        };
        const { h, engine, project } = await setup(hermesLike);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(refused).toHaveLength(6);
        expect(results).toEqual([...refused.map(() => false), true]);
        expect(titleOf(h, chat.id)).toBe('Fix login form button');
    });

    test('refuses the start of the message of a later turn, cut with an ellipsis or not, and the wait goes on for a better title', async () => {
        const second = 'Rework the footer links so they wrap on narrow screens';
        const results: boolean[] = [];
        const later: Script = async function* (turn) {
            if (turn.number === 1) {
                yield* silent(turn);

                return;
            }

            yield { type: 'session', sessionId: `s${turn.number}` };

            if (turn.options.title && 'onTitle' in turn.options.title) {
                const { onTitle } = turn.options.title;

                for (const title of [
                    `${second.slice(0, 30)}…`,
                    `${second.slice(0, 30)}...`,
                    second.slice(0, 12),
                    second,
                ])
                    results.push(onTitle(title));

                results.push(onTitle('Footer links wrap on narrow screens'));
            }

            yield { type: 'done', result: 'ok' };
        };
        const { h, engine, project } = await setup(later);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the first turn to end');
        h.ok('chat.send', { chatId: chat.id, text: second });
        await waitFor(() => engine.closed === 2, 'the second turn to end');
        expect(results).toEqual([false, false, false, false, true]);
        expect(titleOf(h, chat.id)).toBe('Footer links wrap on narrow screens');
    });

    test('takes a title that names Clowdy when the person wrote about it', async () => {
        const { h, engine, project } = await setup(naming('Rename the Clowdy logo'));
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: 'Make the logo of Clowdy bigger in the header, please' });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        expect(titleOf(h, chat.id)).toBe('Rename the Clowdy logo');
    });

    test('is told, once its chat has a name, to keep it, whatever the agent', async () => {
        const { h, engine, project } = await setup(silent);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'cursor' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the first turn to end');
        h.ok('chat.rename', { chatId: chat.id, title: 'Mine' });
        h.ok('chat.send', { chatId: chat.id, text: 'One more thing' });
        await waitFor(() => engine.closed === 2, 'the second turn to end');
        expect(engine.turns[1].title).toEqual({ keep: 'Mine' });
    });

    test('is asked of the agent again on a later turn only while nobody has named the chat', async () => {
        const { h, engine, project } = await setup(silent);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'codex' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the first turn to end');
        // The agent gave nothing: the chat still has the first words, so the next turn may be named.
        h.ok('chat.send', { chatId: chat.id, text: 'And the logout button too' });
        await waitFor(() => engine.closed === 2, 'the second turn to end');
        expect(engine.turns[0].title).toMatchObject({ onTitle: expect.any(Function) });
        expect(engine.turns[1].title).toMatchObject({ onTitle: expect.any(Function) });

        h.ok('chat.rename', { chatId: chat.id, title: 'Mine' });
        h.ok('chat.send', { chatId: chat.id, text: 'One more thing' });
        await waitFor(() => engine.closed === 3, 'the third turn to end');
        // The agent is told the chat's name, whatever the session: it sends the name to a session that is new, and one that continues has its own.
        expect(engine.turns[2].title).toEqual({ keep: 'Mine' });
    });

    test('is waited for by an agent that runs on after its turn, which the daemon stopping ends', async () => {
        const { h, engine, project } = await setup(silent);
        const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'codex' });

        h.ok('chat.send', { chatId: chat.id, text: FIRST });
        await waitFor(() => engine.closed === 1, 'the turn to end');
        // The run's own signal is gone with its turn; the session of an agent left running for a title still hears of the daemon stopping.
        expect(engine.turns[0].signal.aborted).toBe(false);
        await h.stop();
        expect(engine.turns[0].signal.aborted).toBe(true);
    });
});
