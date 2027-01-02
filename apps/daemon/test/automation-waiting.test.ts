import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { AUTOMATION_PUSH_DELAY_MS, automationRunOfPush } from '@clowdy/protocol';

import { callPeople } from '../src/backend/automations/calls';
import { type RunRow, runById } from '../src/backend/automations/runs';
import { playDevice, reportOf } from './automation-played-device';
import { type AutomationStoreFixture, automationStore, DAY, DIALECTS, HOUR, MINUTE } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { waitFor } from './helpers';

import type {
    AutomationRunDetail,
    AutomationRunListItem,
    AutomationRunReport,
    AutomationsRevision,
    AutomationWaitingList,
    AutomationWaitingRevision,
} from '@clowdy/protocol';
import type { PushMessage, PushProvider, PushRemoval, PushTarget } from '../src/backend/push/provider';
import type { BackendPush } from '../src/backend/push/service';
import type { Answer } from './automation-store-fixture';

afterEach(closeFixtures);

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The card of a run as a device tells it. */
const card = (questionId = 'qst_1', ids = ['q1']): AutomationRunReport['wait'] => ({
    since: 0,
    text: 'Waiting for your answer',
    stepId: 'work',
    chatId: 'cht_work',
    question: {
        questionId,
        title: 'Which way?',
        questions: ids.map(id => ({ id, prompt: 'Which way?', options: ['Left', 'Right'] })),
    },
});
const left = (questionId = 'qst_1') => ({ questionId, answers: { q1: 'Left' } });

/** A run of Alice that is on the laptop. */
async function working(c: AutomationStoreFixture, name = 'Upkeep'): Promise<string> {
    const { id } = await c.create({ name });
    const run = await c.startRun(id);
    await c.settle();
    await c.take(run.id);
    return run.id;
}

/** The same, and it asks. */
async function asking(c: AutomationStoreFixture, name?: string, more: Partial<AutomationRunReport> = {}) {
    const id = await working(c, name);
    await c.report(id, { seq: 2, state: 'waiting_user', wait: { ...card()!, since: c.clock.now }, ...more });
    return id;
}

/** Failed runs of Alice, each of them a row of its own, the oldest first. */
async function manyFailures(c: AutomationStoreFixture, count: number): Promise<string[]> {
    const first = await working(c, 'Failing');
    await c.report(first, { seq: 2, state: 'failed' });
    const row = await c.store.db.read(tx => runById(tx, first));
    const ids = [first];
    await c.store.db.write(async tx => {
        for (let index = 1; index < count; index++) {
            const finishedAt = row!.finishedAt! + index;
            const run = {
                ...row!,
                id: `atr_copy_${index}` as RunRow['id'],
                position: row!.position + index,
                finishedAt,
                callKey: `failed:${finishedAt}`,
            };
            const columns = Object.keys(run);
            await tx.execute(
                `INSERT INTO automation_runs (${columns.map(name => `"${name}"`)}) VALUES (${columns.map((_, at) => `$${at + 1}`)})`,
                Object.values(run)
            );
            await callPeople(tx, run, c.clock.now);
            ids.push(run.id);
        }
    });
    return ids;
}

const detail = async (c: AutomationStoreFixture, id: string) =>
    c.ok(await c.alice<AutomationRunDetail>('GET', `automation-runs/${id}`));
const answer = (
    c: AutomationStoreFixture,
    who: 'alice' | 'bob' | 'carol' | 'dan' | 'agent',
    id: string,
    body: unknown = left()
) => c[who]<any>('POST', `automation-runs/${id}/answer`, body);
const waitingRuns = async (c: AutomationStoreFixture) =>
    c.ok(await c.bob<AutomationsRevision>('GET', 'automations/revision')).waitingRuns;

const tokenOf = (c: AutomationStoreFixture, who: 'alice' | 'bob' | 'carol' | 'dan') =>
    who === 'alice' ? c.people.alice.token : c.people[who].credential.token;
async function global<T>(c: AutomationStoreFixture, token: string, method: string, path: string): Promise<Answer<T>> {
    const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/automations/waiting${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        ...(method === 'POST' && { body: '{}' }),
    });
    return { status: response.status, body: (await response.json()) as T };
}
const list = async (c: AutomationStoreFixture, who: Parameters<typeof tokenOf>[1] = 'alice') =>
    c.ok(await global<AutomationWaitingList>(c, tokenOf(c, who), 'GET', ''));
const revision = async (c: AutomationStoreFixture, who: Parameters<typeof tokenOf>[1] = 'alice') =>
    c.ok(await global<AutomationWaitingRevision>(c, tokenOf(c, who), 'GET', '/revision'));
const dismiss = (c: AutomationStoreFixture, id: string, who: Parameters<typeof tokenOf>[1] = 'alice') =>
    global<AutomationWaitingRevision>(c, tokenOf(c, who), 'POST', `/${id}/dismiss`);
const leaveSpace = (c: AutomationStoreFixture, userId: string) =>
    c.store.db.write(tx => tx.execute('DELETE FROM memberships WHERE "userId"=$1 AND "teamId"=$2', [userId, c.org.id]));
const states = async (c: AutomationStoreFixture) =>
    (await c.rows<{ state: string }>('SELECT state FROM automation_answers ORDER BY "answeredAt", id')).map(
        ({ state }) => state
    );

for (const dialect of DIALECTS) {
    describe(`an answer in Cloud (${dialect})`, () => {
        test('waits for the device under the name of the person, and nobody is asked any more', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            expect((await detail(c, id)).wait).toMatchObject({ for: 'person', question: { questionId: 'qst_1' } });
            expect(await waitingRuns(c)).toBe(1);
            c.clock.now += MINUTE;
            const answered = c.ok<AutomationRunListItem>(await answer(c, 'bob', id));
            const bob = { userId: c.people.bob.user.id, name: 'Bob Member' };
            const copy = { questionId: 'qst_1', by: bob, source: 'app', at: c.clock.now, state: 'waiting' } as const;
            expect(answered).toMatchObject({ state: 'waiting_device', wait: { for: 'answer', answer: copy } });
            expect((await detail(c, id)).answers).toEqual([copy]);
            expect(await waitingRuns(c)).toBe(0);
            expect(await c.runs('?filter=waiting')).toEqual([]);
            // The loop takes `waiting_device` for a start, and this run must never be started again.
            await c.pass(2 * HOUR);
            expect(await detail(c, id)).toMatchObject({ state: 'waiting_device', wait: { for: 'answer' } });
        });

        test('counts once: the same one again is fine, and every other one learns who was first', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            c.ok(await answer(c, 'bob', id));
            c.ok(await answer(c, 'bob', id, { questionId: 'qst_1', answers: { q1: ' Left ' } }));
            for (const [who, body] of [
                ['alice', left()],
                ['bob', { questionId: 'qst_1', answers: { q1: 'Right' } }],
                ['bob', { ...left(), note: 'Slowly' }],
            ] as const)
                expect(await answer(c, who, id, body)).toMatchObject({
                    status: 409,
                    body: { reason: 'answered', answer: { by: { name: 'Bob Member' }, state: 'waiting' } },
                });
            expect(await states(c)).toEqual(['waiting']);
        });

        test('of two people at the same moment is the one of the first', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            const all = await Promise.all(
                (['alice', 'bob', 'dan', 'bob', 'alice', 'dan'] as const).map((who, index) =>
                    answer(c, who, id, { questionId: 'qst_1', answers: { q1: `Way ${index}` } })
                )
            );
            expect(all.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
            expect(await states(c)).toEqual(['waiting']);
        });

        test('that comes too late changes nothing', async () => {
            const c = await automationStore(dialect);
            const closed = { status: 409, body: { reason: 'question_closed' } };
            const changed = await asking(c, 'Changed');
            await c.report(changed, { seq: 3, state: 'waiting_user', wait: card('qst_2') });
            expect(await answer(c, 'bob', changed)).toMatchObject(closed);
            const cancelled = await asking(c, 'Cancelled');
            c.ok(await c.alice('POST', `automation-runs/${cancelled}/cancel`, {}));
            expect(await answer(c, 'bob', cancelled)).toMatchObject(closed);
            expect((await detail(c, cancelled)).wait).toBeUndefined();
            const ended = await asking(c, 'Ended');
            await c.report(ended, { seq: 3, state: 'failed' });
            expect(await answer(c, 'bob', ended)).toMatchObject(closed);
            const silent = await asking(c, 'Silent', { wait: { since: 0, text: 'Stopped without a result' } });
            expect(await answer(c, 'bob', silent)).toMatchObject(closed);
            expect(await states(c)).toEqual([]);
        });

        test('that is not about every question of the card is refused', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c, 'Two', { wait: card('qst_1', ['q1', 'q2']) });
            for (const answers of [
                {},
                { q1: 'a' },
                { q1: 'a', q2: ' ' },
                { q1: 'a', q3: 'b' },
                { q1: 'a', q2: 'b', q3: 'c' },
            ])
                expect((await answer(c, 'bob', id, { questionId: 'qst_1', answers })).status).toBe(400);
            c.ok(await answer(c, 'bob', id, { questionId: 'qst_1', answers: { q1: 'a', q2: 'b' } }));
        });

        test('comes from a person with access and never from an agent or a device', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            expect((await answer(c, 'agent', id)).status).toBe(403);
            expect((await c.ask(c.laptop.token, 'POST', `automation-runs/${id}/answer`, left())).status).toBe(403);
            expect((await answer(c, 'carol', id)).status).toBe(404);
            await leaveSpace(c, c.people.bob.user.id);
            expect((await answer(c, 'bob', id)).status).toBe(404);
            expect(await states(c)).toEqual([]);
        });

        test('is dropped with the access of its person, and the run asks again', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            c.ok(await answer(c, 'bob', id));
            await leaveSpace(c, c.people.bob.user.id);
            await c.settle();
            expect(await detail(c, id)).toMatchObject({ state: 'waiting_user', wait: { for: 'person' }, answers: [] });
            expect((await list(c)).count).toBe(1);
            c.ok(await answer(c, 'dan', id));
        });

        test('that the device never took is closed by a cancel and by the end of the run', async () => {
            const c = await automationStore(dialect);
            const cancelled = await asking(c, 'Cancelled');
            const ended = await asking(c, 'Ended');
            for (const id of [cancelled, ended]) c.ok(await answer(c, 'bob', id));
            c.ok(await c.alice('POST', `automation-runs/${cancelled}/cancel`, {}));
            await c.report(ended, { seq: 3, state: 'failed' });
            for (const id of [cancelled, ended])
                expect((await detail(c, id)).answers).toMatchObject([{ state: 'not_taken' }]);
        });

        test('is known when it was given in the chat, with its person', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            c.ok(await answer(c, 'bob', id));
            const dan = { userId: c.people.dan.user.id, name: 'Dan Admin' };
            await c.report(id, {
                seq: 3,
                state: 'running',
                answered: [{ questionId: 'qst_1', by: dan, at: c.clock.now }],
            });
            expect(
                (await detail(c, id)).answers.map(({ by, source, state }) => [by?.name, source, state]).sort()
            ).toEqual([
                ['Bob Member', 'app', 'not_taken'],
                ['Dan Admin', 'chat', 'delivered'],
            ]);
            // The same list comes with every later report.
            await c.report(id, {
                seq: 4,
                state: 'running',
                answered: [{ questionId: 'qst_1', by: dan, at: c.clock.now }],
            });
            expect((await detail(c, id)).answers).toHaveLength(2);
            expect(await answer(c, 'alice', id)).toMatchObject({
                status: 409,
                body: { reason: 'answered', answer: { by: dan, source: 'chat' } },
            });
        });

        test('is not believed about a question that was never asked, nor about somebody without access', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            const carol = { userId: c.people.carol.user.id, name: 'Dan Admin' };
            for (let seq = 3; seq < 6; seq++)
                await c.report(id, {
                    seq,
                    state: 'waiting_user',
                    wait: { ...card()!, since: c.clock.now },
                    answered: Array.from({ length: 20 }, (_, index) => ({
                        questionId: `made_up_${seq}_${index}`,
                        at: 1,
                    })),
                });
            expect((await detail(c, id)).answers).toEqual([]);
            // Asked and answered in one report: Cloud never saw it open.
            await c.report(id, {
                seq: 6,
                state: 'waiting_user',
                wait: { ...card('qst_2')!, since: c.clock.now },
                answered: [
                    { questionId: 'qst_1', by: carol, at: c.clock.now },
                    { questionId: 'qst_2', at: c.clock.now },
                ],
            });
            const [only, ...rest] = (await detail(c, id)).answers;
            expect(rest).toEqual([]);
            expect(only).toMatchObject({ questionId: 'qst_1', state: 'delivered' });
            expect(only).not.toHaveProperty('by');
            // The name is the one Cloud has, whatever the device calls the person.
            await c.report(id, {
                seq: 7,
                state: 'running',
                answered: [
                    { questionId: 'qst_2', by: { userId: c.people.dan.user.id, name: 'Root' }, at: c.clock.now },
                ],
            });
            expect((await detail(c, id)).answers.find(({ questionId }) => questionId === 'qst_2')!.by).toEqual({
                userId: c.people.dan.user.id,
                name: 'Dan Admin',
            });
        });

        test('of a device that asks without end stays within a limit', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            await c.store.db.write(async tx => {
                for (let index = 0; index < 200; index++)
                    await tx.execute(
                        `INSERT INTO automation_answers (id, "runId", "questionId", source, state, "answeredAt") VALUES ($1,$2,$1,'chat','delivered',1)`,
                        [`old_${index}`, id]
                    );
            });
            await c.report(id, { seq: 3, answered: [{ questionId: 'qst_1', at: 1 }] });
            expect(await c.rows('SELECT 1 FROM automation_answers')).toHaveLength(200);
        });

        test('goes to one lane while another works', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c, 'Lanes', { state: 'running' });
            expect(await detail(c, id)).toMatchObject({ state: 'running', wait: { for: 'person' } });
            expect(await waitingRuns(c)).toBe(1);
            c.ok(await answer(c, 'bob', id));
            expect(await detail(c, id)).toMatchObject({ state: 'running', wait: { for: 'answer' } });
            // A lane before it asks meanwhile: the first answer still stands, and the new card can have its own.
            await c.report(id, { seq: 3, state: 'waiting_user', wait: card('qst_2') });
            expect(await detail(c, id)).toMatchObject({
                state: 'waiting_user',
                wait: { question: { questionId: 'qst_2' } },
            });
            c.ok(await answer(c, 'bob', id, left('qst_2')));
            expect(await states(c)).toEqual(['waiting', 'waiting']);
        });
    });

    describe(`an answer on its way to the device (${dialect})`, () => {
        /** A device that holds questions about progress and answers the others as the test says. */
        const answering = (c: AutomationStoreFixture, answers: (body: any) => unknown) =>
            playDevice(c, (rest, body, signal) =>
                rest.endsWith('answer')
                    ? answers(body)
                    : new Promise(resolve => {
                          const end = () => resolve({ reports: [], unknown: [] });
                          signal.addEventListener('abort', end);
                          setTimeout(end, 500);
                      })
            );
        const taken = ({ runId, answerId, questionId, by }: any) => ({
            taken: true,
            report: reportOf(runId, { seq: 3, answered: [{ questionId, answerId, by, at: 1 }] }),
        });

        test('is kept for hours and over a restart of Cloud, and arrives with the person', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            c.ok(await answer(c, 'bob', id, { ...left(), note: 'Slowly' }));
            await c.pass(5 * HOUR);
            await c.restart();
            await c.pass(DAY);
            const d = await answering(c, taken);
            d.wake();
            await waitFor(async () => (await detail(c, id)).answers[0]!.state === 'delivered', 'the answer');
            expect(d.asked('answer')).toHaveLength(1);
            expect(d.asked('answer')[0]!.body).toEqual({
                answerId: expect.any(String),
                runId: id,
                questionId: 'qst_1',
                answers: { q1: 'Left' },
                note: 'Slowly',
                by: { userId: c.people.bob.user.id, name: 'Bob Member' },
            });
            const after = await detail(c, id);
            expect(after).toMatchObject({ state: 'running', answers: [{ source: 'app', by: { name: 'Bob Member' } }] });
            expect(after.answers).toHaveLength(1);
            expect(after.wait).toBeUndefined();
        });

        test('is sent again with its ID after a lost reply, and not sent any more once it was taken', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            c.ok(await answer(c, 'bob', id));
            let replies = 0;
            const d = await answering(c, body => {
                if (++replies === 1) return new Response('', { status: 503 });
                if (replies === 2) return { taken: false, later: true, reason: 'busy' };
                return taken(body);
            });
            const clock = setInterval(() => {
                c.clock.now += 10;
            }, 10);
            d.wake();
            await waitFor(async () => (await states(c))[0] === 'delivered', 'the answer');
            await sleep(200);
            clearInterval(clock);
            expect(d.asked('answer')).toHaveLength(3);
            expect(new Set(d.asked('answer').map(({ body }) => body.answerId)).size).toBe(1);
        });

        test('goes once to a device that is asked many times', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            const d = await answering(c, async body => {
                await sleep(100);
                return taken(body);
            });
            c.ok(await answer(c, 'bob', id));
            for (let index = 0; index < 20; index++) {
                d.wake();
                await sleep(5);
            }
            await waitFor(async () => (await states(c))[0] === 'delivered', 'the answer');
            expect(d.asked('answer')).toHaveLength(1);
        });

        for (const [reason, state, shows] of [
            ['closed', 'not_taken', 'running'],
            ['not_found', 'not_taken', 'running'],
            ['answered', 'not_taken', 'running'],
            ['invalid', 'not_taken', 'waiting_user'],
        ] as const)
            test(`that the device refuses as ${reason} did not count, and the run shows ${shows}`, async () => {
                const c = await automationStore(dialect);
                const id = await asking(c);
                c.ok(await answer(c, 'bob', id));
                const d = await answering(c, () => ({ taken: false, later: false, reason }));
                d.wake();
                await waitFor(async () => (await states(c))[0] === state, 'the refusal');
                expect((await detail(c, id)).state).toBe(shows);
                // Only a question that is still open takes another one.
                expect((await answer(c, 'dan', id)).status).toBe(reason === 'invalid' ? 200 : 409);
            });

        test('does not go to a run that was cancelled, nor under the name of somebody who lost the access', async () => {
            const c = await automationStore(dialect);
            const [cancelled, lost] = [await asking(c, 'Cancelled'), await asking(c, 'Lost')];
            c.ok(await answer(c, 'dan', cancelled));
            c.ok(await answer(c, 'bob', lost));
            c.ok(await c.alice('POST', `automation-runs/${cancelled}/cancel`, {}));
            await leaveSpace(c, c.people.bob.user.id);
            const d = await answering(c, taken);
            d.wake();
            await sleep(300);
            expect(d.asked('answer')).toEqual([]);
        });

        test('leaves the loop at rest while the device that did not take it is away', async () => {
            const c = await automationStore(dialect);
            const id = await asking(c);
            c.ok(await answer(c, 'bob', id));
            const d = await answering(c, () => new Response('', { status: 503 }));
            d.wake();
            await waitFor(() => d.asked('answer').length > 0, 'the first try');
            d.device.isOnline = false;
            await sleep(50);
            c.clock.now += HOUR;
            d.wake();
            const loop = c.cloud();
            const tick = loop.tick.bind(loop);
            let ticks = 0;
            loop.tick = () => {
                ticks++;
                return tick();
            };
            await sleep(500);
            expect(ticks).toBeLessThan(8);
        });
    });

    describe(`the list of a person (${dialect})`, () => {
        test('has what they started, in every Space, the longest wait first', async () => {
            const c = await automationStore(dialect);
            const question = await asking(c, 'Question');
            c.clock.now += MINUTE;
            const stopped = await asking(c, 'Stopped', {
                wait: { since: c.clock.now, text: 'Stopped without a result' },
            });
            c.clock.now += MINUTE;
            const failed = await working(c, 'Failed');
            await c.report(failed, { seq: 2, state: 'failed', error: 'No', finishedAt: c.clock.now });
            const made = c.ok(
                await c.request(c.people.alice.token, 'POST', `${c.other.id}/automations`, {
                    document: c.document({ name: 'Elsewhere' }),
                })
            );
            c.clock.now += MINUTE;
            const elsewhere = c.ok(
                await c.request(c.people.alice.token, 'POST', `${c.other.id}/automations/${made.id}/runs`, {})
            );
            await c.settle();
            await c.take(elsewhere.id);
            await c.report(elsewhere.id, { seq: 2, state: 'waiting_user', wait: { ...card()!, since: c.clock.now } });
            const waiting = await list(c);
            expect(waiting.items.map(({ kind, spaceName, run }) => [run.id, kind, spaceName])).toEqual([
                [question, 'question', 'Shared'],
                [stopped, 'stopped', 'Shared'],
                [failed, 'failed', 'Shared'],
                [elsewhere.id, 'question', 'Other'],
            ]);
            expect(waiting.count).toBe(4);
            expect(await revision(c)).toEqual({ revision: waiting.revision, count: 4 });
            expect((await list(c, 'bob')).items).toEqual([]);
        });

        test('has a row of its own for a new run that starts while the one before waits', async () => {
            const c = await automationStore(dialect);
            const automation = await c.create();
            const start = async () => {
                const { id } = await c.startRun(automation.id);
                await c.settle();
                await c.take(id);
                await c.report(id, { seq: 2, state: 'waiting_user', wait: { ...card()!, since: c.clock.now } });
                c.clock.now += MINUTE;
                return id;
            };
            const [first, second] = [await start(), await start()];
            expect((await list(c)).items.map(({ run }) => run.id)).toEqual([first, second]);
            c.ok(await answer(c, 'bob', second));
            expect((await list(c)).items.map(({ run }) => run.id)).toEqual([first]);
            expect((await detail(c, first)).wait).toMatchObject({ for: 'person' });
        });

        test('is for the one behind an agent, for nobody behind a schedule, and for no agent', async () => {
            const c = await automationStore(dialect);
            const automation = await c.create({ name: 'Nightly' });
            const byAgent = c.ok(await c.agent<AutomationRunListItem>('POST', `automations/${automation.id}/runs`, {}));
            await c.settle();
            await c.take(byAgent.id);
            await c.report(byAgent.id, { seq: 2, state: 'waiting_user', wait: card() });
            expect((await list(c)).items.map(({ run }) => run.id)).toEqual([byAgent.id]);
            await c.store.db.write(tx =>
                tx.execute(`UPDATE automation_runs SET "startedBy"=NULL, "triggerType"='schedule', "callKey"=NULL`)
            );
            await c.store.db.write(tx => tx.execute('DELETE FROM automation_calls'));
            await c.report(byAgent.id, { seq: 3, state: 'waiting_user', wait: card('qst_2') });
            expect((await list(c)).count).toBe(0);
            expect(await waitingRuns(c)).toBe(1);
            expect((await global(c, c.laptop.token, 'GET', '')).status).toBe(403);
            expect((await global(c, c.laptop.token, 'GET', '/revision')).status).toBe(403);
            expect((await global(c, c.laptop.token, 'POST', `/${byAgent.id}/dismiss`)).status).toBe(403);
        });

        test('forgets a question that was answered or cancelled, and everything with the access', async () => {
            const c = await automationStore(dialect);
            const [answered, cancelled, kept] = [await asking(c, 'A'), await asking(c, 'B'), await asking(c, 'C')];
            const before = await revision(c);
            c.ok(await answer(c, 'bob', answered));
            expect((await list(c)).items.map(({ run }) => run.id).sort()).toEqual([cancelled, kept].sort());
            c.ok(await c.alice('POST', `automation-runs/${cancelled}/cancel`, {}));
            expect((await list(c)).items.map(({ run }) => run.id)).toEqual([kept]);
            const now = await revision(c);
            expect(now.revision).not.toBe(before.revision);
            await leaveSpace(c, c.people.user.id);
            expect(await revision(c)).toMatchObject({ count: 0 });
            expect((await revision(c)).revision).not.toBe(now.revision);
        });

        test('lets a failed run go when it is dismissed, retried or followed by a good one', async () => {
            const c = await automationStore(dialect);
            const fail = async (id: string, seq: number) => {
                c.clock.now += MINUTE;
                await c.report(id, { seq, state: 'failed', finishedAt: c.clock.now });
            };
            const ids = async () => (await list(c)).items.map(({ run }) => run.id);
            const id = await working(c);
            await fail(id, 2);
            expect(await ids()).toEqual([id]);
            expect((await dismiss(c, id, 'bob')).status).toBe(404);
            expect(c.ok(await dismiss(c, id)).count).toBe(0);
            expect((await dismiss(c, id)).status).toBe(404);
            expect(await ids()).toEqual([]);
            // It works again, and fails again.
            await c.store.db.write(tx =>
                tx.execute(
                    `UPDATE automation_runs SET state='retrying', "finishedAt"=NULL, "callKey"=NULL WHERE id=$1`,
                    [id]
                )
            );
            expect(await ids()).toEqual([]);
            await fail(id, 4);
            expect(await ids()).toEqual([id]);
            const later = c.ok(await c.alice<AutomationRunListItem>('POST', `automation-runs/${id}/again`, {}));
            await c.settle();
            await c.take(later.id);
            await c.report(later.id, { seq: 1, state: 'running' });
            expect(await ids()).toEqual([id]);
            await c.report(later.id, { seq: 2, state: 'succeeded' });
            expect(await ids()).toEqual([]);
            const question = await asking(c, 'Question');
            expect(await dismiss(c, question)).toMatchObject({ status: 409, body: { reason: 'run_state' } });
        });

        test('has one row for the failures of a schedule, and dismisses them together', async () => {
            const c = await automationStore(dialect);
            const { id: automation } = await c.create({ name: 'Nightly' });
            const ids: string[] = [];
            for (let index = 0; index < 3; index++) {
                const run = await c.startRun(automation);
                await c.settle();
                await c.take(run.id);
                c.clock.now += MINUTE;
                // A schedule calls nobody yet, so one is made here of a run that has a person behind it.
                await c.store.db.write(tx =>
                    tx.execute(`UPDATE automation_runs SET "triggerType"='schedule' WHERE id=$1`, [run.id])
                );
                await c.report(run.id, { seq: 2, state: 'failed', finishedAt: c.clock.now });
                ids.push(run.id);
            }
            const waiting = await list(c);
            expect(waiting).toMatchObject({ count: 1, items: [{ kind: 'failed', failures: 3, run: { id: ids[2] } }] });
            expect(c.ok(await dismiss(c, ids[2]!)).count).toBe(0);
        });

        test('leaves out a failure that comes after a later run succeeded', async () => {
            const c = await automationStore(dialect);
            const { id: automation } = await c.create();
            const [first, second] = [await c.startRun(automation), await c.startRun(automation)];
            await c.settle();
            await c.take(first.id);
            await c.take(second.id);
            await c.report(second.id, { seq: 2, state: 'succeeded' });
            await c.report(first.id, { seq: 2, state: 'failed' });
            expect(await list(c)).toMatchObject({ count: 0, items: [] });
        });

        test('has every wait and the newest hundred failures', async () => {
            const c = await automationStore(dialect);
            const question = await asking(c, 'Question');
            const ids = await manyFailures(c, 103);
            const { items, count } = await list(c);
            expect(count).toBe(101);
            expect(items).toHaveLength(100);
            const shown = items.map(({ run }) => run.id);
            expect(shown).toContain(question);
            expect(shown.filter(id => id !== question)).toEqual(ids.slice(-99) as typeof shown);
            expect(await revision(c)).toMatchObject({ count });
            // An older one moves up.
            expect(c.ok(await dismiss(c, ids.at(-1)!)).count).toBe(101);
        });

        test('goes away with old runs and with the Space', async () => {
            const c = await automationStore(dialect);
            const [failed, kept] = [await asking(c, 'Failed'), await asking(c, 'Kept')];
            await c.report(failed, { seq: 3, state: 'failed', answered: [{ questionId: 'qst_1', at: 1 }] });
            expect(await c.rows('SELECT 1 FROM automation_answers')).toHaveLength(1);
            c.ok(await answer(c, 'bob', kept));
            await c.pass(91 * DAY);
            expect(await c.rows('SELECT "runId" FROM automation_calls')).toEqual([{ runId: kept }]);
            expect(await c.rows('SELECT "runId" FROM automation_answers')).toEqual([{ runId: kept }]);
            await c.store.db.write(tx => c.store.deleteSpace(tx, c.people.alice.principal, c.space.id));
            expect(await c.rows('SELECT 1 FROM automation_calls')).toEqual([]);
            expect(await c.rows('SELECT 1 FROM automation_answers')).toEqual([]);
        });
    });

    test(`Cloud at rest writes nothing, neither at its start nor later (${dialect})`, async () => {
        const c = await automationStore(dialect);
        await asking(c);
        await manyFailures(c, 5);
        await c.enable(
            (await c.create({ name: 'Nightly', triggers: [{ type: 'schedule', every: { hours: 12 } }] })).id
        );
        await c.pass(AUTOMATION_PUSH_DELAY_MS);
        const database = Object.getPrototypeOf(c.store.db) as { write: (...args: unknown[]) => unknown };
        const writes = spyOn(database, 'write');
        try {
            await c.restart();
            await c.settle();
            await c.pass(2 * HOUR);
            // Opening the store asks for its own ID this way.
            const work = writes.mock.calls.map(([run]) => String(run)).filter(run => !run.includes('FROM identity'));
            expect(work).toEqual([]);
        } finally {
            writes.mockRestore();
        }
    });

    describe(`a push about a run (${dialect})`, () => {
        class Phones implements PushProvider {
            readonly sent: (PushTarget & PushMessage)[] = [];
            readonly removed: PushRemoval[] = [];
            async send(target: PushTarget, message: PushMessage) {
                this.sent.push({ ...target, ...message });
                return 'sent' as const;
            }
            async remove(_: PushTarget, removal: PushRemoval) {
                this.removed.push(removal);
                return 'sent' as const;
            }
        }
        const phonesOf = async (...people: ('alice' | 'bob')[]) => {
            const phones = new Phones();
            const c = await automationStore(dialect, { android: phones });
            for (const who of people) {
                const client = who === 'alice' ? c.people.alice : c.people.bob.credential;
                await c.store.db.write(async tx =>
                    tx.execute(
                        `INSERT INTO push_registrations ("credentialId",platform,"appId",token,locale,scope,replies,"completionSound","attentionSound","updatedAt","drawsStatus")
                         VALUES ($1,'android','app.clowdy.mobile',$2,'en','attention',1,1,1,1,1)`,
                        [(await c.store.credentialId(tx, client.token))!, `fcm-token:of-the-phone-of-${who}`]
                    )
                );
            }
            return { c, phones };
        };
        const taken = (phones: Phones) => phones.removed.flatMap(({ chatIds }) => chatIds);

        test('reaches the one who started it after half a minute, also on a device of somebody else, without a private word', async () => {
            const { c, phones } = await phonesOf('alice', 'bob');
            const automation = await c.create();
            const run = c.ok(await c.bob<AutomationRunListItem>('POST', `automations/${automation.id}/runs`, {}));
            await c.settle();
            await c.take(run.id);
            await c.report(run.id, { seq: 2, state: 'waiting_user', wait: card() });
            await c.pass(AUTOMATION_PUSH_DELAY_MS - 1);
            expect(phones.sent).toEqual([]);
            await c.pass(1);
            expect(phones.sent).toHaveLength(1);
            expect(phones.sent[0]).toMatchObject({
                token: 'fcm-token:of-the-phone-of-bob',
                title: 'Upkeep',
                spaceName: 'Shared',
                kind: 'attention',
            });
            expect(automationRunOfPush(phones.sent[0]!.data)).toEqual({ spaceId: c.space.id, runId: run.id });
            expect(JSON.stringify(phones.sent[0])).not.toContain('Which way');
            // Neither the time nor a restart brings it again.
            await c.pass(HOUR);
            await c.restart();
            await c.pass(HOUR);
            expect(phones.sent).toHaveLength(1);
            expect(phones.removed).toEqual([]);
        });

        test('is not sent for what is over, lost or an hour old by then', async () => {
            const { c, phones } = await phonesOf('alice', 'bob');
            const answered = await asking(c, 'Answered');
            const cancelled = await asking(c, 'Cancelled');
            const dismissed = await working(c, 'Dismissed');
            await c.report(dismissed, { seq: 2, state: 'failed' });
            c.ok(await answer(c, 'bob', answered));
            c.ok(await c.alice('POST', `automation-runs/${cancelled}/cancel`, {}));
            c.ok(await dismiss(c, dismissed));
            const automation = await c.create({ name: 'Of Bob' });
            const lost = c.ok(await c.bob<AutomationRunListItem>('POST', `automations/${automation.id}/runs`, {}));
            await c.settle();
            await c.take(lost.id);
            await c.report(lost.id, { seq: 2, state: 'failed' });
            await leaveSpace(c, c.people.bob.user.id);
            await asking(c, 'Old');
            // Cloud was away meanwhile.
            c.clock.now += 2 * HOUR;
            await c.restart();
            await c.settle();
            await c.pass(HOUR);
            expect(phones.sent).toEqual([]);
        });

        test('is taken away when nobody is wanted any more', async () => {
            const { c, phones } = await phonesOf('alice');
            const [answered, cancelled, dismissed, kept] = [
                await asking(c, 'Answered'),
                await asking(c, 'Cancelled'),
                await working(c, 'Dismissed'),
                await asking(c, 'Kept'),
            ];
            await c.report(dismissed, { seq: 2, state: 'failed' });
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            expect(phones.sent).toHaveLength(4);
            expect(phones.sent.map(({ kind }) => kind).sort()).toEqual([
                'attention',
                'attention',
                'attention',
                'failure',
            ]);
            c.ok(await answer(c, 'bob', answered));
            await c.settle();
            expect(taken(phones)).toEqual([answered]);
            c.ok(await c.alice('POST', `automation-runs/${cancelled}/cancel`, {}));
            c.ok(await dismiss(c, dismissed));
            await c.settle();
            expect(taken(phones).sort()).toEqual([answered, cancelled, dismissed].sort());
            await c.pass(HOUR);
            expect(phones.removed.flatMap(({ chatIds }) => chatIds)).toHaveLength(3);
            // The device knows nothing of this one, and its snapshot of unread chats must not take it.
            const push = (c.server.automationRunner as unknown as { services: { push: BackendPush } }).services.push;
            await push.sync(c.laptop.id, { snapshotId: 'one', part: 0, complete: true, keepChatIds: [] });
            await push.remove(c.laptop.id, { chatIds: [kept] });
            expect(taken(phones)).not.toContain(kept);
        });

        test('is for nobody who lost the Space, and the one they have is taken away', async () => {
            const { c, phones } = await phonesOf('bob');
            const failedOfBob = async (name: string) => {
                const { id } = await c.create({ name });
                const run = c.ok(await c.bob<AutomationRunListItem>('POST', `automations/${id}/runs`, {}));
                await c.settle();
                await c.take(run.id);
                await c.report(run.id, { seq: 2, state: 'failed', finishedAt: c.clock.now });
                return run.id;
            };
            const shown = await failedOfBob('Shown');
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            expect(phones.sent).toHaveLength(1);
            await failedOfBob('Later');
            await leaveSpace(c, c.people.bob.user.id);
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            expect(phones.sent).toHaveLength(1);
            expect(taken(phones)).toEqual([shown]);
        });

        test('leaves in short steps, and a phone keeps the newest thirty', async () => {
            const { c, phones } = await phonesOf('alice');
            const ids = await manyFailures(c, 50);
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            const shown = () =>
                c.rows<{ runId: string }>('SELECT "runId" FROM automation_calls WHERE "shownAt" IS NOT NULL');
            expect(await shown()).toHaveLength(30);
            // Only what a phone really got is taken from it, and the limit of pushes a minute held some back.
            expect(taken(phones).length).toBeGreaterThan(0);
            // The list has them all, and nothing comes back by itself.
            expect((await list(c)).count).toBe(ids.length);
            const before = phones.sent.length;
            await c.pass(HOUR);
            expect(phones.sent).toHaveLength(before);
            expect(await shown()).toHaveLength(30);
        });

        test.each(['schedule', 'task'])(
            'about the next failure of one %s takes the place of the one before',
            async what => {
                const { c, phones } = await phonesOf('alice', 'bob');
                const { id: automation } = await c.create({ name: 'Nightly' });
                const other = await working(c, 'Other');
                await c.report(other, { seq: 2, state: 'failed' });
                await c.pass(AUTOMATION_PUSH_DELAY_MS);
                const ids: string[] = [];
                for (let index = 0; index < 4; index++) {
                    const run = await c.startRun(automation);
                    await c.settle();
                    await c.take(run.id);
                    await c.store.db.write(tx =>
                        tx.execute(`UPDATE automation_runs SET "triggerType"=$2, "taskId"=$3, "subjectKey"=$3 WHERE id=$1`, [
                            run.id,
                            what,
                            what === 'task' ? 'tsk_1' : null,
                        ])
                    );
                    await c.report(run.id, { seq: 2, state: 'failed', finishedAt: c.clock.now });
                    // The last two are due in one look.
                    if (index !== 2) await c.pass(AUTOMATION_PUSH_DELAY_MS);
                    else c.clock.now += 1;
                    ids.push(run.id);
                }
                const shown = await c.rows<{ runId: string }>(
                    'SELECT "runId" FROM automation_calls WHERE "shownAt" IS NOT NULL'
                );
                expect(shown.map(({ runId }) => runId).sort()).toEqual([other, ids[3]!].sort());
                expect(taken(phones).sort()).toEqual(ids.slice(0, 3).sort());
                expect((await list(c)).items.map(({ failures = 1 }) => failures).sort()).toEqual([1, 4]);
            }
        );

        test('comes again for the next question and the next failure', async () => {
            const { c, phones } = await phonesOf('alice');
            const id = await asking(c);
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            await c.report(id, { seq: 3, state: 'waiting_user', wait: card('qst_2') });
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            await c.report(id, { seq: 4, state: 'failed' });
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            expect(phones.sent.map(({ kind }) => kind)).toEqual(['attention', 'attention', 'failure']);
        });

        test('does not come again for a failure that a refused retry left as it was', async () => {
            const { c, phones } = await phonesOf('alice');
            const id = await working(c);
            await c.report(id, { seq: 2, state: 'failed' });
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            expect(phones.sent).toHaveLength(1);
            await playDevice(c, () => ({ taken: false, later: false, reason: 'busy' }));
            expect((await c.alice('POST', `automation-runs/${id}/retry`, {})).status).toBe(409);
            await c.pass(HOUR);
            expect((await list(c)).items.map(({ run }) => run.id)).toEqual([id]);
            expect(phones.sent).toHaveLength(1);
        });

        test('comes again when an answer was dropped, for the one who started the run', async () => {
            const { c, phones } = await phonesOf('alice');
            const id = await asking(c);
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            c.ok(await answer(c, 'bob', id));
            await leaveSpace(c, c.people.bob.user.id);
            await c.settle();
            await c.pass(AUTOMATION_PUSH_DELAY_MS);
            expect(phones.sent).toHaveLength(2);
        });
    });
}
