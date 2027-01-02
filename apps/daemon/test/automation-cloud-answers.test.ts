import { afterEach, describe, expect, test } from 'bun:test';

import { NoAnswer } from '../src/backend/automations/deviceRuns';
import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { cloudAutomations } from './automation-cloud-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { waitFor } from './helpers';

import type { AutomationRunDetail, AutomationRunListItem, AutomationWaitingList } from '@clowdy/protocol';
import type { CloudAutomations } from './automation-cloud-fixture';

afterEach(closeFixtures);

const options = [
    { id: 'left', label: 'Left' },
    { id: 'right', label: 'Right' },
];

/** A run on a real device that asked its question, and what its agent heard. */
async function asked() {
    const heard: string[] = [];
    const c: CloudAutomations = await cloudAutomations({
        script: async function* (turn) {
            yield { type: 'session', sessionId: `s-${turn.number}` };
            const ask = turn.options.tools.find(({ name }) => name === 'ask_user')!;
            const answer = await ask.execute(
                { questions: [{ id: 'way', prompt: 'Which way?', options }] },
                turn.options.signal
            );
            heard.push(JSON.stringify(answer));
            yield* turn.call('automation_done', { result: 'Done' });
            yield { type: 'done' };
        },
    });
    const automation = await c.create({ work: { ask: true }, flow: [{ agent: 'work', do: 'Go' }] });
    const { id } = await c.start(automation.id);
    const run = await c.until(id, 'waiting_user');
    const { question, chatId } = run.wait as { question: { questionId: string }; chatId: string };
    const bob = c.bob.credential.token;
    const answer = (words: string, token = bob) =>
        c.request<AutomationRunListItem & { reason?: string }>(token, 'POST', `automation-runs/${id}/answer`, {
            questionId: question.questionId,
            answers: { q1: words },
        });
    const waiting = async () =>
        (await (await c.f.call(c.admin, '/v1/automations/waiting')).json()) as AutomationWaitingList;
    const agentRun = getChat(c.h.store.db, chatId)!.orchestratorRunId!;
    const cards = () =>
        listItems(c.h.store.db, agentRun, 0).flatMap(({ body }) => (body.kind === 'question' ? [body] : []));
    const inChat = (words: string) =>
        c.command(c.bob.credential.token, {
            type: 'run.answer',
            runId: agentRun,
            questionId: question.questionId,
            answer: words,
        });
    return { ...c, id, heard, answer, waiting, cards, inChat, questionId: question.questionId, bobToken: bob };
}

describe('an answer given in Cloud', () => {
    test('while the device is off arrives when it is back, once and as the person', async () => {
        const c = await asked();
        expect((await c.waiting()).items.map(({ kind, run }) => [kind, run.id])).toEqual([['question', c.id]]);
        c.leave();
        await waitFor(() => !c.device.isOnline(c.machineId), 'the device to be off');
        expect(c.ok(await c.answer('Left'))).toMatchObject({ state: 'waiting_device', device: { online: false } });
        expect(await c.answer('Right', c.admin)).toMatchObject({ status: 409, body: { reason: 'answered' } });
        expect((await c.waiting()).count).toBe(0);
        await Bun.sleep(300);
        expect(c.heard).toEqual([]);
        await c.comeBack();
        const run: AutomationRunDetail = await c.until(c.id, 'succeeded');
        expect(run.answers).toMatchObject([{ state: 'delivered', source: 'app', by: { name: c.bob.user.name } }]);
        expect(c.heard).toHaveLength(1);
        expect(c.heard[0]).toContain('Left');
        expect(c.cards()).toMatchObject([{ answer: 'Left', answeredBy: { userId: c.bob.user.id } }]);
    });

    test('whose reply was lost again and again is taken once', async () => {
        const c = await asked();
        const send = c.device.answer.bind(c.device);
        let sent = 0;
        c.device.answer = async (...args) => {
            const said = await send(...args);
            if (++sent < 3) throw new NoAnswer('lost');
            return said;
        };
        c.ok(await c.answer('Left'));
        const run = await c.until(
            c.id,
            ({ state, answers }) => state === 'succeeded' && answers[0]!.state === 'delivered'
        );
        expect(run.answers).toHaveLength(1);
        expect(c.heard).toHaveLength(1);
    });

    test('at the same moment as one in the chat counts once, and Cloud knows whose it was', async () => {
        const c = await asked();
        const [inCloud, inChat] = await Promise.all([c.answer('Left'), c.inChat('Right')]);
        const run = await c.until(c.id, 'succeeded');
        expect(c.heard).toHaveLength(1);
        const counted = run.answers.filter(({ state }) => state === 'delivered');
        expect(counted).toHaveLength(1);
        const isFromChat = counted[0]!.source === 'chat';
        expect(c.heard[0]).toContain(isFromChat ? 'Right' : 'Left');
        expect(isFromChat ? inChat.status : inCloud.status).toBe(200);
    });

    test('after one in the chat is refused with the name of its person', async () => {
        const c = await asked();
        expect((await c.inChat('Right')).status).toBe(200);
        await c.until(c.id, 'succeeded');
        expect(await c.answer('Left', c.admin)).toMatchObject({
            status: 409,
            body: { reason: 'answered', answer: { source: 'chat', by: { name: c.bob.user.name } } },
        });
        expect(c.heard[0]).toContain('Right');
    });

    test('of a run that was cancelled while the device was off never arrives', async () => {
        const c = await asked();
        c.leave();
        c.ok(await c.answer('Left'));
        c.ok(await c.request(c.admin, 'POST', `automation-runs/${c.id}/cancel`, {}));
        await c.comeBack();
        const run = await c.until(c.id, 'cancelled');
        expect(run.answers).toMatchObject([{ state: 'not_taken' }]);
        expect(c.heard).toEqual([]);
        expect(c.cards()[0]!.answer).toBeUndefined();
    });

    test('of a person who lost the access meanwhile never arrives, and another one does', async () => {
        const c = await asked();
        c.leave();
        c.ok(await c.answer('Left'));
        await c.store.db.write(tx => tx.execute('DELETE FROM memberships WHERE "userId"=$1', [c.bob.user.id]));
        await c.comeBack();
        await c.until(c.id, ({ state, answers }) => state === 'waiting_user' && answers.length === 0);
        expect(c.heard).toEqual([]);
        c.ok(await c.answer('Right', c.admin));
        await c.until(c.id, 'succeeded');
        expect(c.heard).toHaveLength(1);
        expect(c.heard[0]).toContain('Right');
    });

    test('is refused to an agent on the device', async () => {
        const c = await asked();
        const body = { questionId: c.questionId, answers: { q1: 'Left' } };
        expect((await c.agent('POST', `automation-runs/${c.id}/answer`, body)).status).toBe(403);
        expect(c.heard).toEqual([]);
    });
});
