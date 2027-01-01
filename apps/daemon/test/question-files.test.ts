import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_ATTACHMENTS_PER_MESSAGE, QUESTION_ANSWERED_REASON, ROUTES } from '@clowdy/protocol';

import { listProjectComposerDrafts } from '../src/db/clientState';
import { MIGRATIONS } from '../src/db/migrations';
import { AgentRegistry } from '../src/engine/acp/registry';
import { resultFiles } from '../src/engine/tool-result';
import { conversationRecord } from '../src/runs/history';
import { describeItem } from '../src/runs/threads';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { Attachment, Chat, CommandResult, StreamItem } from '@clowdy/protocol';
import type { EngineEvent } from '../src/engine/types';
import type { Harness, Script, Turn } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const OPTIONS = [{ id: 'blue', label: 'Blue' }];

/** A message the agent says whole and ends, with its id when it gives one. */
const say = (text: string, messageId?: string): EngineEvent[] => [
    { type: 'text', delta: text, done: false },
    { type: 'text', delta: '', done: true, ...(messageId !== undefined && { messageId }) },
];

/** What the agent was answered, question by question. */
type Answers = unknown[];

/** A first session that asks `questions` questions one after the other through the tool, keeps what it was answered, says a message and ends. Later sessions only end. */
function asking(questions: number, answers: Answers): Script {
    return async function* (turn: Turn) {
        yield { type: 'session', sessionId: turn.options.resumeSessionId ?? `s${turn.number}` };

        if (turn.number === 1) {
            for (let index = 0; index < questions; index++) {
                answers.push(
                    yield* turn.call('ask_user', {
                        questions: [{ id: `q${index + 1}`, prompt: `Which one ${index + 1}?`, options: OPTIONS }],
                    })
                );
            }

            yield* say('answer 1', 'm1');
        }

        yield { type: 'done', result: 'done' };
    };
}

/** An agent that cannot ask a question while its turn runs: the question stops the turn and lives on until it is answered (`durable`). */
function durableAsking(): Script {
    return async function* (turn: Turn) {
        yield { type: 'session', sessionId: `s${turn.number}` };

        if (turn.number === 1) {
            await turn.options.tools
                .find(tool => tool.name === 'ask_user')!
                .execute({ questions: [{ id: 'q1', prompt: 'Which one?', options: OPTIONS }] }, turn.options.signal);
        }

        yield { type: 'done', result: 'done' };
    };
}

async function setup(script: Script, { durable = false, canFork = false } = {}) {
    const engine = new ScriptEngine(script);
    const agents = new AgentRegistry();

    engine.canFork = canFork;

    if (durable) {
        agents.questionElicitation = () => false;
    }

    const h = await startHarness({}, { engines: scriptEngines(engine), agents });

    harnesses.push(h);

    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' }) as { chat: Chat };

    return { h, engine, project, chat };
}

const upload = async (h: Harness, projectId: string, name: string, text = 'the notes'): Promise<Attachment> =>
    (await (
        await h.fetch(`/v1/projects/${projectId}/attachments?name=${encodeURIComponent(name)}`, {
            method: 'POST',
            body: new TextEncoder().encode(text),
            headers: { 'content-type': 'text/plain' },
        })
    ).json()) as Attachment;

const folderOf = (h: Harness, file: Attachment) => join(h.config.dataDir, 'attachments', file.id);
const pathOf = (h: Harness, file: Attachment) => join(folderOf(h, file), file.name);
const rowOf = (h: Harness, id: string) =>
    h.store.db.query('SELECT chat_id, run_id, project_id FROM attachments WHERE id = ?').get(id) as {
        chat_id: string | null;
        run_id: string | null;
        project_id: string;
    } | null;

/** How the agent reads a file of an answer, by hand: the list the composer's mention spelling makes. */
const listing = (h: Harness, file: Attachment) => `- @${pathOf(h, file)} (${file.mediaType}, ${file.size} B)`;

type QuestionBody = Extract<StreamItem['body'], { kind: 'question' }>;

const questionsOf = (h: Harness, runId: string) =>
    (h.store.db.query('SELECT body FROM stream_items WHERE run_id = ? ORDER BY seq').all(runId) as { body: string }[])
        .map(row => JSON.parse(row.body) as StreamItem['body'])
        .filter((body): body is QuestionBody => body.kind === 'question');

/** The nth question as the agent put it up, once the run waits for the person to answer it. */
async function opened(h: Harness, runId: string, nth: number): Promise<QuestionBody> {
    return waitFor(
        () => {
            const question = questionsOf(h, runId)[nth];

            return question && question.answer === undefined && h.run(runId).status === 'waiting_user'
                ? question
                : undefined;
        },
        `question ${nth + 1} to open`
    );
}

const answer = (h: Harness, runId: string, question: QuestionBody, text: string, attachmentIds?: string[]) =>
    h.send('run.answer', {
        runId,
        questionId: question.questionId,
        answer: text,
        ...(attachmentIds && { attachmentIds }),
    });

const errorOf = (result: CommandResult) => (result.ok ? undefined : result.error.code);
const itemsOverHttp = async (h: Harness, runId: string) =>
    (await (await h.fetch(`/v1/runs/${runId}/items`)).json()) as StreamItem[];

describe('an answer that carries files (the agent is waiting on the question)', () => {
    test('words with a file: the agent reads the words and then the list, the item keeps the words and shows the file', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(1, answers));
        const file = await upload(h, project.id, 'notes.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });
        const question = await opened(h, runId, 0);

        expect(answer(h, runId, question, 'Admins only', [file.id]).ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        expect(answers).toEqual([
            {
                answer: `Admins only\n\nAttached files:\n${listing(h, file)}`,
                answers: { 'Which one 1?': `Admins only\n\nAttached files:\n${listing(h, file)}` },
            },
        ]);
        expect(resultFiles(answers[0])).toEqual([
            { id: file.id, path: pathOf(h, file), mediaType: file.mediaType, size: file.size },
        ]);

        const [item] = questionsOf(h, runId);

        // The words alone are the answer of the item; the line that says where the files are is for the agent only.
        expect(item.answer).toBe('Admins only');
        expect(item.attachments).toEqual([file]);
        expect(rowOf(h, file.id)).toEqual({ chat_id: chat.id, run_id: runId, project_id: project.id });
    });

    test('the item reads the same over the API and the event as a message with files does', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(1, answers));
        const file = await upload(h, project.id, 'notes.txt');
        const sent = await upload(h, project.id, 'sent.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Look', attachmentIds: [sent.id] });
        const question = await opened(h, runId, 0);
        const before = h.store.headCursor();

        answer(h, runId, question, 'Admins only', [file.id]);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        const items = await itemsOverHttp(h, runId);
        const user = items.find(item => item.body.kind === 'user')!.body as { attachments?: Attachment[] };
        const asked = items.find(item => item.body.kind === 'question')!.body as QuestionBody;
        const events = h
            .events(before)
            .flatMap(({ data }) =>
                data.type === 'stream.item' && data.item.body.kind === 'question' ? [data.item] : []
            );

        expect(user.attachments).toEqual([sent]);
        expect(asked.attachments).toEqual([file]);
        expect(Object.keys(asked.attachments![0]).sort()).toEqual(Object.keys(user.attachments![0]).sort());
        expect((events.at(-1)!.body as QuestionBody).attachments).toEqual([file]);
        expect((events.at(-1)!.body as QuestionBody).answer).toBe('Admins only');
    });

    test('a file with no words: the agent reads the list alone and the item has no words', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(1, answers));
        const file = await upload(h, project.id, 'notes.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });
        const question = await opened(h, runId, 0);

        expect(answer(h, runId, question, '', [file.id]).ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        expect(answers).toEqual([
            {
                answer: `Attached files:\n${listing(h, file)}`,
                answers: { 'Which one 1?': `Attached files:\n${listing(h, file)}` },
            },
        ]);
        expect(questionsOf(h, runId)[0]).toMatchObject({ answer: '', attachments: [file] });
    });

    test('an answer of words alone has no files on the item and reads as it did', async () => {
        const answers: Answers = [];
        const { h, chat } = await setup(asking(1, answers));
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });
        const question = await opened(h, runId, 0);

        expect(answer(h, runId, question, ' Blue ').ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        expect(answers).toEqual([{ answer: 'Blue', answers: { 'Which one 1?': 'Blue' } }]);
        expect(questionsOf(h, runId)[0].answer).toBe('Blue');
        expect(questionsOf(h, runId)[0]).not.toHaveProperty('attachments');
    });

    test("an option picked with a file: the option's label leads the list, whether the answer names the label or the id", async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(2, answers));
        const first = await upload(h, project.id, 'first.txt', 'one');
        const second = await upload(h, project.id, 'second.txt', 'two!');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        expect(answer(h, runId, await opened(h, runId, 0), 'Blue', [first.id]).ok).toBe(true);
        expect(answer(h, runId, await opened(h, runId, 1), 'blue', [second.id]).ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        expect(answers).toEqual([
            {
                answer: `Blue\n\nAttached files:\n${listing(h, first)}`,
                answers: { 'Which one 1?': `Blue\n\nAttached files:\n${listing(h, first)}` },
            },
            {
                answer: `Blue\n\nAttached files:\n${listing(h, second)}`,
                answers: { 'Which one 2?': `Blue\n\nAttached files:\n${listing(h, second)}` },
            },
        ]);
        expect(questionsOf(h, runId).map(question => [question.answer, question.attachments])).toEqual([
            ['Blue', [first]],
            ['blue', [second]],
        ]);
    });

    test('files go in the order given, and more than one of them is listed line by line', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(1, answers));
        const log = await upload(h, project.id, 'build log.txt', 'log');
        const shot = await upload(h, project.id, 'shot.txt', 'shot');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        answer(h, runId, await opened(h, runId, 0), 'See these', [shot.id, log.id]);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        // A name with a space is quoted, as the composer writes a mention.
        expect(answers).toEqual([
            {
                answer: `See these\n\nAttached files:\n${listing(h, shot)}\n- @"${pathOf(h, log)}" (text/plain, 3 B)`,
                answers: {
                    'Which one 1?': `See these\n\nAttached files:\n${listing(h, shot)}\n- @"${pathOf(h, log)}" (text/plain, 3 B)`,
                },
            },
        ]);
        expect(questionsOf(h, runId)[0].attachments).toEqual([shot, log]);
    });

    test('a refused file leaves the question open and every file unclaimed; the next answer can still carry files', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(2, answers));
        const other = h.openRepo('other');
        const used = await upload(h, project.id, 'used.txt');
        const foreign = await upload(h, other.id, 'foreign.txt');
        const sentWithMessage = await upload(h, project.id, 'message.txt');
        const good = await upload(h, project.id, 'good.txt');
        const { chat: second } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        // The first question takes a file; the second then meets a file that was sent already, as the answer to the first.
        expect(answer(h, runId, await opened(h, runId, 0), 'one', [used.id]).ok).toBe(true);

        const question = await opened(h, runId, 1);

        h.ok('chat.send', { chatId: second.id, text: 'Read this', attachmentIds: [sentWithMessage.id] });

        const tooMany = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => `att_${index}`);
        const refusals: [string[], NonNullable<ReturnType<typeof errorOf>>, string][] = [
            [['att_unknown'], 'not_found', 'an unknown file'],
            [[foreign.id], 'not_found', 'a file of another project'],
            [[used.id], 'conflict', 'a file sent with an earlier answer'],
            [[sentWithMessage.id], 'conflict', 'a file sent with a message'],
            [[good.id, 'att_unknown'], 'not_found', 'a good file with an unknown one'],
            [[good.id, good.id], 'invalid', 'a file listed twice'],
            [tooMany, 'invalid', 'too many files'],
            [[], 'invalid', 'nothing at all'],
        ];

        for (const [ids, code, what] of refusals) {
            expect(errorOf(answer(h, runId, question, ids.length === 0 ? '  ' : 'two', ids)), what).toBe(code);
            expect(h.run(runId).status, what).toBe('waiting_user');
            expect(questionsOf(h, runId)[1].answer, what).toBeUndefined();
            expect(questionsOf(h, runId)[1], what).not.toHaveProperty('attachments');
            expect(rowOf(h, good.id)?.chat_id, what).toBeNull();
        }

        expect(answers).toHaveLength(1);
        expect(answer(h, runId, question, 'two', [good.id]).ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        expect(answers[1]).toEqual({
            answer: `two\n\nAttached files:\n${listing(h, good)}`,
            answers: { 'Which one 2?': `two\n\nAttached files:\n${listing(h, good)}` },
        });
    });

    test('a question that was answered takes no second answer, and its files stay with the first', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(asking(1, answers));
        const first = await upload(h, project.id, 'first.txt');
        const late = await upload(h, project.id, 'late.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });
        const question = await opened(h, runId, 0);

        answer(h, runId, question, 'one', [first.id]);

        expect(errorOf(answer(h, runId, question, 'again', [late.id]))).toBe('conflict');
        expect(rowOf(h, late.id)?.chat_id).toBeNull();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        expect(answers).toEqual([
            {
                answer: `one\n\nAttached files:\n${listing(h, first)}`,
                answers: { 'Which one 1?': `one\n\nAttached files:\n${listing(h, first)}` },
            },
        ]);
    });
});

describe('an answer that carries files (the question outlived the agent session)', () => {
    async function durable() {
        const base = await setup(durableAsking(), { durable: true });
        const { runId } = base.h.ok('chat.send', { chatId: base.chat.id, text: 'Pick one' });
        const question = await opened(base.h, runId, 0);

        expect(question.durable).toBe(true);
        expect(base.engine.closed).toBe(1);

        return { ...base, runId, question };
    }

    test('the turn the answer starts reads the words and then the list, and the item keeps the words and the files', async () => {
        const { h, engine, project, chat, runId, question } = await durable();
        const file = await upload(h, project.id, 'notes.txt');

        // A refused file leaves the question as it was, still waiting for an answer.
        expect(errorOf(answer(h, runId, question, 'Admins only', ['att_unknown']))).toBe('not_found');
        expect(h.run(runId).status).toBe('waiting_user');
        expect(questionsOf(h, runId)[0].answer).toBeUndefined();
        expect(engine.turns).toHaveLength(1);

        expect(answer(h, runId, question, 'Admins only', [file.id]).ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');

        expect(engine.turns).toHaveLength(2);
        expect(engine.turns[1].prompt).toContain(
            `The user's answer: Admins only\n\nAttached files:\n${listing(h, file)}\n\nUse this answer in the current work.`
        );
        expect(questionsOf(h, runId)[0]).toMatchObject({ answer: 'Admins only', attachments: [file], delivered: true });
        expect(rowOf(h, file.id)).toEqual({ chat_id: chat.id, run_id: runId, project_id: project.id });
    });

    test('a file with no words reaches the new turn as the list alone', async () => {
        const { h, engine, project, runId, question } = await durable();
        const file = await upload(h, project.id, 'notes.txt');

        expect(answer(h, runId, question, '', [file.id]).ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');

        expect(engine.turns[1].prompt).toContain(
            `The user's answer: Attached files:\n${listing(h, file)}\n\nUse this answer in the current work.`
        );
        expect(questionsOf(h, runId)[0]).toMatchObject({ answer: '', attachments: [file] });
    });

    test('the answer deletes the drafts of its question and later copies of them are refused', async () => {
        const { h, project, chat, runId, question } = await durable();
        const base = `question:${chat.id}:${question.questionId}`;
        const kept = [chat.id, `${base}0:`];
        const put = (key: string) =>
            h.fetch(ROUTES.projectComposerDraft(project.id, key), {
                method: 'PUT',
                body: JSON.stringify({ chatId: chat.id, doc: { type: 'doc', content: [] }, files: [] }),
                headers: { 'content-type': 'application/json' },
            });
        const keys = () => listProjectComposerDrafts(h.store.db, project.id).map(draft => draft.key);

        for (const key of [base, `${base}:q1`, `${base}:`, ...kept]) expect((await put(key)).status).toBe(200);
        const cursor = h.store.headCursor();
        expect(answer(h, runId, question, 'Blue').ok).toBe(true);

        expect(keys().sort()).toEqual([...kept].sort());
        const deleted = h.store
            .eventsAfter(cursor, project.id, 100)
            .flatMap(({ data }) => (data.type === 'composerDraft.deleted' ? [data.key] : []));
        expect(deleted.sort()).toEqual([base, `${base}:`, `${base}:q1`].sort());

        const refused = await put(`${base}:`);
        expect(refused.status).toBe(409);
        expect(((await refused.json()) as { error: { details: unknown } }).error.details).toEqual({
            reason: QUESTION_ANSWERED_REASON,
        });
        expect(keys().sort()).toEqual([...kept].sort());

        // What an older daemon let back in goes with the upgrade.
        for (const key of [`${base}:`, `${base}:q1`]) {
            h.store.db
                .query(`INSERT INTO composer_drafts VALUES (?, ?, 'owner', ?, '{"type":"doc"}', '[]', NULL, 1, 1)`)
                .run(project.id, chat.id, key);
        }
        MIGRATIONS.find(migration => migration.version === 87)!.up(h.store.db);
        expect(keys().sort()).toEqual([...kept].sort());
    });

    test('a cancelled question keeps its drafts', async () => {
        const { h, project, chat, runId, question } = await durable();
        const key = `question:${chat.id}:${question.questionId}:`;
        const put = () =>
            h.fetch(ROUTES.projectComposerDraft(project.id, key), {
                method: 'PUT',
                body: JSON.stringify({ chatId: chat.id, doc: { type: 'doc', content: [] }, files: [] }),
                headers: { 'content-type': 'application/json' },
            });

        expect((await put()).status).toBe(200);
        h.ok('run.cancelQuestion', { runId, questionId: question.questionId });
        expect((await put()).status).toBe(200);
        MIGRATIONS.find(migration => migration.version === 87)!.up(h.store.db);
        expect(listProjectComposerDrafts(h.store.db, project.id).map(draft => draft.key)).toEqual([key]);
    });

    test('words alone read as they did, with no list', async () => {
        const { h, engine, runId, question } = await durable();

        expect(
            h.send('run.answerWithNote', { runId, questionId: question.questionId, answer: 'A', note: { text: ' ' } })
                .ok
        ).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');

        expect(engine.turns[1].prompt).toContain("The user's answer: A\n\nUse this answer in the current work.");
        expect(engine.turns[1].prompt).not.toContain('Attached files:');
        expect(questionsOf(h, runId)[0]).not.toHaveProperty('attachments');
        expect(questionsOf(h, runId)[0]).not.toHaveProperty('note');
    });

    test('an already sent file is refused and the question stays open', async () => {
        const { h, engine, project, runId, question } = await durable();
        const sent = await upload(h, project.id, 'sent.txt');
        const { chat: other } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };

        h.ok('chat.send', { chatId: other.id, text: 'Read this', attachmentIds: [sent.id] });

        expect(errorOf(answer(h, runId, question, 'Admins only', [sent.id]))).toBe('conflict');
        expect(h.run(runId).status).toBe('waiting_user');
        expect(questionsOf(h, runId)[0].answer).toBeUndefined();
        expect(engine.turns).toHaveLength(1);
    });
});

describe('the files of an answer go with the chat', () => {
    test('deleting the chat removes the files of the answer, rows and folders, and keeps an upload nobody sent', async () => {
        const { h, project, chat } = await setup(asking(1, []));
        const file = await upload(h, project.id, 'notes.txt');
        const waiting = await upload(h, project.id, 'waiting.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        answer(h, runId, await opened(h, runId, 0), 'Admins only', [file.id]);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        expect(existsSync(pathOf(h, file))).toBe(true);

        h.ok('chat.delete', { chatId: chat.id });

        expect(rowOf(h, file.id)).toBeNull();
        expect(existsSync(folderOf(h, file))).toBe(false);
        expect(rowOf(h, waiting.id)).not.toBeNull();
        expect(existsSync(pathOf(h, waiting))).toBe(true);
    });

    test('archiving the chat keeps them', async () => {
        const { h, project, chat } = await setup(asking(1, []));
        const file = await upload(h, project.id, 'notes.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        answer(h, runId, await opened(h, runId, 0), '', [file.id]);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });

        expect(rowOf(h, file.id)).toMatchObject({ chat_id: chat.id });
        expect(existsSync(pathOf(h, file))).toBe(true);
    });

    test('deleting the project removes them', async () => {
        const { h, project, chat } = await setup(asking(1, []));
        const file = await upload(h, project.id, 'notes.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        answer(h, runId, await opened(h, runId, 0), 'Admins only', [file.id]);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        h.ok('project.delete', { projectId: project.id });

        expect(rowOf(h, file.id)).toBeNull();
        expect(existsSync(folderOf(h, file))).toBe(false);
    });

    test('a fork of the chat has copies of them, so deleting the source takes none of the fork', async () => {
        const { h, project, chat } = await setup(asking(1, []), { canFork: true });
        const file = await upload(h, project.id, 'notes.txt');
        const report = await upload(h, project.id, 'report.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        const question = await opened(h, runId, 0);
        h.ok('run.answerWithNote', {
            runId,
            questionId: question.questionId,
            answer: 'Admins only',
            attachmentIds: [file.id],
            note: { text: 'Rollout details', attachmentIds: [report.id] },
        });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        const source = (await (await h.fetch(`/v1/chats/${chat.id}/items`)).json()) as StreamItem[];
        const reply = source.find(item => item.body.kind === 'assistant')!;
        const { chat: made } = (await h.okAsync('chat.fork', { chatId: chat.id, itemId: reply.id })) as { chat: Chat };
        const inherited = questionsOf(h, made.orchestratorRunId as string)[0];
        const [copy] = inherited.attachments!;
        const [reportCopy] = inherited.note!.attachments!;

        expect(inherited.answer).toBe('Admins only');
        expect(copy).toMatchObject({ name: 'notes.txt', mediaType: 'text/plain', size: file.size });
        expect(copy.id).not.toBe(file.id);
        expect(rowOf(h, copy.id)).toEqual({
            chat_id: made.id,
            run_id: made.orchestratorRunId ?? null,
            project_id: project.id,
        });
        expect(rowOf(h, file.id)).toMatchObject({ chat_id: chat.id });
        expect(inherited.note?.text).toBe('Rollout details');
        expect(reportCopy).toMatchObject({ name: 'report.txt', mediaType: 'text/plain', size: report.size });
        expect(reportCopy.id).not.toBe(report.id);
        expect(rowOf(h, reportCopy.id)).toMatchObject({ chat_id: made.id, run_id: made.orchestratorRunId });

        h.ok('chat.delete', { chatId: chat.id });

        expect(existsSync(folderOf(h, file))).toBe(false);
        expect(existsSync(pathOf(h, copy))).toBe(true);
        expect(rowOf(h, copy.id)).not.toBeNull();
        expect(existsSync(folderOf(h, report))).toBe(false);
        expect(existsSync(pathOf(h, reportCopy))).toBe(true);
    });

    test('editing a message from before the question drops its files with the rest of the stream', async () => {
        const { h, project, chat } = await setup(asking(1, []), { canFork: true });
        const file = await upload(h, project.id, 'notes.txt');
        const report = await upload(h, project.id, 'report.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick one' });

        const question = await opened(h, runId, 0);
        h.ok('run.answerWithNote', {
            runId,
            questionId: question.questionId,
            answer: 'Admins only',
            attachmentIds: [file.id],
            note: { text: '', attachmentIds: [report.id] },
        });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        const source = (await (await h.fetch(`/v1/chats/${chat.id}/items`)).json()) as StreamItem[];
        const result = await h.sendAsync('chat.edit', { chatId: chat.id, itemId: source[0].id, text: 'Pick again' });

        expect(result.ok).toBe(true);
        expect(rowOf(h, file.id)).toBeNull();
        expect(existsSync(folderOf(h, file))).toBe(false);
        expect(rowOf(h, report.id)).toBeNull();
        expect(existsSync(folderOf(h, report))).toBe(false);
    });
});

describe('what is told again of an answer with files', () => {
    const notes: Attachment = { id: 'att_1', name: 'notes.txt', mediaType: 'text/plain', size: 9 };
    const asked = (extra: Partial<QuestionBody>): StreamItem => ({
        id: 'itm_1',
        runId: 'run_1',
        seq: 1,
        at: 1,
        body: { kind: 'question', questionId: 'q1', title: 'Which?', options: [], ...extra },
    });

    test('the record of a lost session names the files beside the words, and alone when there are no words', () => {
        const record = (extra: Partial<QuestionBody>) =>
            conversationRecord([asked(extra)], [])!
                .split('<earlier_conversation>\n')[1]!
                .split('\n</earlier_conversation>')[0];

        expect(record({ answer: 'Admins only', attachments: [notes] })).toBe(
            'You asked the user: Which? They answered: Admins only [files: notes.txt]'
        );
        expect(record({ answer: '', attachments: [notes] })).toBe(
            'You asked the user: Which? They answered: [files: notes.txt]'
        );
        expect(record({ answer: 'Admins only' })).toBe('You asked the user: Which? They answered: Admins only');
        expect(record({ answer: 'Admins only', note: { text: 'Rollout details', attachments: [notes] } })).toBe(
            'You asked the user: Which? They answered: Admins only\nAdditional comment: Rollout details [files: notes.txt]'
        );
    });

    test("a thread's log line names them as well", () => {
        expect(describeItem(asked({ answer: 'Admins only', attachments: [notes] }))).toBe(
            'question: Which? (answered: Admins only [files: notes.txt])'
        );
        expect(describeItem(asked({ answer: '', attachments: [notes] }))).toBe(
            'question: Which? (answered: [files: notes.txt])'
        );
        expect(describeItem(asked({ answer: 'Admins only' }))).toBe('question: Which? (answered: Admins only)');
        expect(
            describeItem(asked({ answer: 'Admins only', note: { text: 'Rollout details', attachments: [notes] } }))
        ).toBe('question: Which? (answered: Admins only) (additional comment: Rollout details [files: notes.txt])');
    });
});

describe('multiple questions at once', () => {
    test('delivers per-question answers and per-question files to the waiting agent', async () => {
        const answers: Answers = [];
        const { h, project, chat } = await setup(async function* (turn: Turn) {
            yield { type: 'session', sessionId: `s${turn.number}` };
            if (turn.number === 1) {
                answers.push(
                    yield* turn.call('ask_user', {
                        questions: [
                            {
                                id: 'auth',
                                prompt: 'Which auth methods?',
                                multiSelect: true,
                                options: [
                                    { id: 'oauth', label: 'OAuth', recommended: true },
                                    { id: 'smtp', label: 'SMTP' },
                                ],
                            },
                            {
                                id: 'notes',
                                prompt: 'Any extra context?',
                                options: [{ id: 'none', label: 'None' }],
                            },
                        ],
                    })
                );
            }
            yield { type: 'done', result: 'done' };
        });
        const file = await upload(h, project.id, 'creds.txt');
        const report = await upload(h, project.id, 'report.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Configure auth' });
        const question = await opened(h, runId, 0);

        expect(question.questions).toHaveLength(2);
        expect(question.acceptsNote).toBe(true);
        expect(errorOf(h.send('run.answer', { runId, questionId: question.questionId, answer: 'OAuth' }))).toBe(
            'invalid'
        );
        expect(
            errorOf(
                h.send('run.answer', {
                    runId,
                    questionId: question.questionId,
                    answers: { auth: { answer: 'OAuth' }, notes: { answer: '   ' } },
                })
            )
        ).toBe('invalid');
        expect(
            errorOf(
                h.send('run.answer', {
                    runId,
                    questionId: question.questionId,
                    answers: {
                        auth: { answer: 'OAuth', attachmentIds: [file.id] },
                        notes: { answer: 'See file', attachmentIds: [file.id] },
                    },
                })
            )
        ).toBe('invalid');

        const command = {
            runId,
            questionId: question.questionId,
            answers: {
                auth: { answer: 'OAuth, SMTP' },
                notes: { answer: 'Use these keys', attachmentIds: [file.id] },
            },
        };
        expect(
            errorOf(h.send('run.answerWithNote', { ...command, note: { text: '', attachmentIds: [file.id] } }))
        ).toBe('invalid');
        expect(
            errorOf(h.send('run.answerWithNote', { ...command, note: { text: '', attachmentIds: ['att_unknown'] } }))
        ).toBe('not_found');
        expect(rowOf(h, file.id)?.chat_id).toBeNull();
        expect(questionsOf(h, runId)[0].answer).toBeUndefined();
        const ok = h.send('run.answerWithNote', {
            ...command,
            note: { text: '  Use staging first  ', attachmentIds: [report.id] },
        });

        expect(ok.ok).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        expect(answers).toEqual([
            {
                answer: `Which auth methods?: OAuth, SMTP\n\nAny extra context?: Use these keys\n\nAttached files:\n${listing(h, file)}\n\nAdditional comment:\nUse staging first\n\nAttached files:\n${listing(h, report)}`,
                answers: {
                    'Which auth methods?': 'OAuth, SMTP',
                    'Any extra context?': `Use these keys\n\nAttached files:\n${listing(h, file)}`,
                },
            },
        ]);
        expect(resultFiles(answers[0])).toEqual([
            { id: file.id, path: pathOf(h, file), mediaType: file.mediaType, size: file.size },
            { id: report.id, path: pathOf(h, report), mediaType: report.mediaType, size: report.size },
        ]);
        expect(questionsOf(h, runId)[0].answers).toEqual({
            auth: { answer: 'OAuth, SMTP' },
            notes: { answer: 'Use these keys', attachments: [file] },
        });
        const [stored] = questionsOf(h, runId);
        expect(stored.attachments).toEqual([file]);
        expect(stored.note).toEqual({ text: 'Use staging first', attachments: [report] });
        expect((await itemsOverHttp(h, runId)).find(item => item.body.kind === 'question')?.body).toMatchObject({
            note: { text: 'Use staging first', attachments: [report] },
        });
        expect(rowOf(h, report.id)).toMatchObject({ chat_id: chat.id, run_id: runId });
    });

    test('durable multi-question forwards every question, answer and attachment to the next turn', async () => {
        const { h, engine, project, chat } = await setup(
            async function* (turn: Turn) {
                yield { type: 'session', sessionId: `s${turn.number}` };
                if (turn.number === 1) {
                    await turn.options.tools
                        .find(tool => tool.name === 'ask_user')!
                        .execute(
                            {
                                questions: [
                                    { id: 'q1', prompt: 'First?', options: [{ id: 'a', label: 'Alpha' }] },
                                    { id: 'q2', prompt: 'Second?', options: [{ id: 'b', label: 'Beta' }] },
                                    { id: 'q3', prompt: 'Third?', options: [{ id: 'c', label: 'Gamma' }] },
                                    { id: 'q4', prompt: 'Fourth?', options: [{ id: 'd', label: 'Delta' }] },
                                    { id: 'q5', prompt: 'Fifth?', options: [{ id: 'e', label: 'Epsilon' }] },
                                ],
                            },
                            turn.options.signal
                        );
                }
                yield { type: 'done', result: 'done' };
            },
            { durable: true }
        );
        const file = await upload(h, project.id, 'spec.txt');
        const report = await upload(h, project.id, 'report.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Ask all five' });
        const question = await opened(h, runId, 0);
        expect(question.questions?.map(entry => entry.id)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']);
        expect(question.acceptsNote).toBe(true);

        expect(
            h.send('run.answerWithNote', {
                runId,
                questionId: question.questionId,
                answers: {
                    q1: { answer: 'Alpha' },
                    q2: { answer: 'Custom', attachmentIds: [file.id] },
                    q3: { answer: 'Gamma' },
                    q4: { answer: 'Delta' },
                    q5: { answer: 'Epsilon' },
                },
                note: { text: '', attachmentIds: [report.id] },
            }).ok
        ).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');

        expect(engine.turns).toHaveLength(2);
        expect(engine.turns[1].prompt).toContain('Question: First?\nAnswer: Alpha');
        expect(engine.turns[1].prompt).toContain(
            `Question: Second?\nAnswer: Custom\n\nAttached files:\n${listing(h, file)}`
        );
        expect(engine.turns[1].prompt).toContain('Question: Third?\nAnswer: Gamma');
        expect(engine.turns[1].prompt).toContain('Question: Fourth?\nAnswer: Delta');
        expect(engine.turns[1].prompt).toContain(
            `Question: Fifth?\nAnswer: Epsilon\n\nAdditional comment:\nAttached files:\n${listing(h, report)}`
        );
        expect(questionsOf(h, runId)[0].note).toEqual({ text: '', attachments: [report] });
    });

    test('per-question notes carry text and attachments on live and durable cards, survive fork, and drop on edit', async () => {
        const answers: unknown[] = [];
        const { h, engine, project, chat } = await setup(
            async function* (turn: Turn) {
                yield { type: 'session', sessionId: `s${turn.number}` };
                if (turn.number === 1) {
                    answers.push(
                        await turn.options.tools
                            .find(tool => tool.name === 'ask_user')!
                            .execute(
                                {
                                    questions: [
                                        {
                                            id: 'q1',
                                            prompt: 'How should steps report success?',
                                            options: [{ id: 'explicit', label: 'Explicit result command' }],
                                        },
                                        {
                                            id: 'q2',
                                            prompt: 'Where to store logs?',
                                            options: [{ id: 'sqlite', label: 'SQLite' }],
                                        },
                                    ],
                                },
                                turn.options.signal
                            )
                    );
                }
                yield* say('Done', 'm1');
                yield { type: 'done', result: 'done' };
            },
            { canFork: true }
        );
        const subFile = await upload(h, project.id, 'sub-note.txt');
        const roundFile = await upload(h, project.id, 'round-note.txt');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Ask two' });
        const question = await opened(h, runId, 0);

        expect(question.acceptsQuestionNotes).toBe(true);
        // A file cannot be shared between a per-question note and the round note.
        expect(
            errorOf(
                h.send('run.answerWithNote', {
                    runId,
                    questionId: question.questionId,
                    answers: {
                        q1: {
                            answer: 'Explicit result command',
                            note: { text: 'Only warn once', attachmentIds: [subFile.id] },
                        },
                        q2: { answer: 'SQLite' },
                    },
                    note: { text: 'Round note', attachmentIds: [subFile.id] },
                })
            )
        ).toBe('invalid');

        expect(
            h.send('run.answerWithNote', {
                runId,
                questionId: question.questionId,
                answers: {
                    q1: {
                        answer: 'Explicit result command',
                        note: { text: 'Only warn once before failing', attachmentIds: [subFile.id] },
                    },
                    q2: { answer: 'SQLite', note: { text: '   ' } },
                },
                note: { text: 'Apply to v2 only', attachmentIds: [roundFile.id] },
            }).ok
        ).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to end');

        expect(answers).toEqual([
            {
                answer: `How should steps report success?: Explicit result command\nNote: Only warn once before failing\n\nAttached files:\n${listing(h, subFile)}\n\nWhere to store logs?: SQLite\n\nAdditional comment:\nApply to v2 only\n\nAttached files:\n${listing(h, roundFile)}`,
                answers: {
                    'How should steps report success?': `Explicit result command\nNote: Only warn once before failing\n\nAttached files:\n${listing(h, subFile)}`,
                    'Where to store logs?': 'SQLite',
                },
            },
        ]);
        expect(resultFiles(answers[0])).toEqual([
            { id: subFile.id, path: pathOf(h, subFile), mediaType: subFile.mediaType, size: subFile.size },
            { id: roundFile.id, path: pathOf(h, roundFile), mediaType: roundFile.mediaType, size: roundFile.size },
        ]);
        expect(questionsOf(h, runId)[0].answers).toEqual({
            q1: {
                answer: 'Explicit result command',
                note: { text: 'Only warn once before failing', attachments: [subFile] },
            },
            q2: { answer: 'SQLite' },
        });

        // Fork copies per-question note attachments cleanly.
        const source = (await (await h.fetch(`/v1/chats/${chat.id}/items`)).json()) as StreamItem[];
        const reply = source.find(item => item.body.kind === 'assistant')!;
        const { chat: forked } = (await h.okAsync('chat.fork', { chatId: chat.id, itemId: reply.id })) as {
            chat: Chat;
        };
        const forkedQuestion = questionsOf(h, forked.orchestratorRunId as string)[0];
        const copiedSubFile = forkedQuestion.answers?.q1?.note?.attachments?.[0];
        expect(copiedSubFile).toMatchObject({ name: 'sub-note.txt' });
        expect(copiedSubFile?.id).not.toBe(subFile.id);
        expect(existsSync(pathOf(h, copiedSubFile!))).toBe(true);

        // Editing before the question drops its per-question note attachment on the source chat without affecting the fork.
        const edited = await h.sendAsync('chat.edit', { chatId: chat.id, itemId: source[0].id, text: 'Ask again' });
        expect(edited.ok).toBe(true);
        expect(rowOf(h, subFile.id)).toBeNull();
        expect(existsSync(pathOf(h, copiedSubFile!))).toBe(true);
        expect(engine.turns.length).toBeGreaterThanOrEqual(1);
    });

    test('durable single-question card forwards its per-question note and attachments to the continuation turn', async () => {
        const { h, engine, project, chat } = await setup(
            async function* (turn: Turn) {
                yield { type: 'session', sessionId: `s${turn.number}` };
                if (turn.number === 1) {
                    await turn.options.tools
                        .find(tool => tool.name === 'ask_user')!
                        .execute(
                            {
                                questions: [
                                    {
                                        id: 'storage',
                                        prompt: 'Where should bookings live?',
                                        options: [{ id: 'sqlite', label: 'SQLite', recommended: true }],
                                    },
                                ],
                            },
                            turn.options.signal
                        );
                }
                yield { type: 'done', result: 'done' };
            },
            { durable: true }
        );
        const schema = await upload(h, project.id, 'schema.sql');
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Pick storage' });
        const question = await opened(h, runId, 0);
        expect(question.acceptsQuestionNotes).toBe(true);

        expect(
            h.send('run.answer', {
                runId,
                questionId: question.questionId,
                answers: {
                    storage: {
                        answer: 'SQLite',
                        note: { text: 'Keep WAL mode on', attachmentIds: [schema.id] },
                    },
                },
            }).ok
        ).toBe(true);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');

        expect(engine.turns).toHaveLength(2);
        expect(engine.turns[1].prompt).toContain(
            `The user's answer: SQLite\n\nNote:\nKeep WAL mode on\n\nAttached files:\n${listing(h, schema)}`
        );
        expect(questionsOf(h, runId)[0].answers?.storage?.note).toEqual({
            text: 'Keep WAL mode on',
            attachments: [schema],
        });
    });
});
