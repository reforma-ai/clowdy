import { afterEach, describe, expect, test } from 'bun:test';

import {
    checksEvent,
    commentEvent,
    EVE,
    lineCommentEvent,
    pullRequestEvent,
    reviewEvent,
} from '../../../packages/integrations/src/github/payloads';
import { DIALECTS, type Dialect, MINUTE } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { withGitHub } from './github-module-fixture';

import type { AutomationRunMessage, AutomationRunMessaged } from '@clowdy/protocol';

afterEach(closeFixtures);

const TAG = '@clowdy-test';
const PULL = 'https://github.com/acme/app/pull/12';
const LINK = [{ number: 12, url: PULL }];
const BOTH = [
    { type: 'event', connection: 'acme', on: 'opened' },
    { type: 'event', connection: 'acme', on: 'tagged' },
] as const;

/** Cloud, GitHub and a device that says of every message what the test says. */
async function fixture(dialect: Dialect) {
    const d = await withGitHub(dialect);
    await d.bind();
    const says: { answer: AutomationRunMessaged | ((message: AutomationRunMessage) => AutomationRunMessaged) } = {
        answer: { taken: true },
    };
    const played = { isOnline: true, away: [] as string[] };
    const messages: (AutomationRunMessage & { machineId: string })[] = [];
    /** Only the messages reach the device. A start or a question about progress finds it away. */
    const play = () => {
        const { eventStarts } = d.cloud().services as unknown as { eventStarts: { device: object } };
        eventStarts.device = {
            isOnline: (machineId: string) => played.isOnline && !played.away.includes(machineId),
            message: async (machineId: string, _space: string, message: AutomationRunMessage) => {
                messages.push({ ...message, machineId });
                return typeof says.answer === 'function' ? says.answer(message) : says.answer;
            },
        };
    };
    play();
    /** A run that is at work and says that the pull request is its own. */
    const linker = async (name: string, { machineId = d.laptop.id, outsider = false } = {}) => {
        const automation = await d.create({ name });
        await d.enable(automation.id);
        const run = await d.startRun(automation.id);
        await d.take(run.id);
        await d.store.db.write(tx =>
            tx.execute('UPDATE automation_runs SET "machineId"=$2, outsider=$3 WHERE id=$1', [
                run.id,
                machineId,
                Number(outsider),
            ])
        );
        await d.report(run.id, { pullRequests: LINK } as never, machineId);
        return run.id;
    };
    /** A run of an automation that opened the pull request. */
    const maker = async () => {
        const fix = await d.create({ name: 'Fix' });
        await d.enable(fix.id);
        const run = await d.startRun(fix.id);
        await d.take(run.id);
        d.github.pulls.set(12, { openedAt: d.clock.now });
        await d.report(run.id, { state: 'succeeded', pullRequests: LINK } as never);
        await d.pass(5 * MINUTE);
        return run.id;
    };
    const review = (more: object = {}) =>
        d.automate({}, { triggers: BOTH as never, where: { device: 'Laptop', folder: 'app', chat: 'same' }, ...more });
    const runsOf = (automation: { id: string }) => d.runs(`?automation=${automation.id}`);
    const open = async () => (await d.rows('SELECT 1 FROM integration_events WHERE "tryAt" IS NOT NULL')).length;
    return { ...d, says, played, play, messages, linker, maker, review, runsOf, open };
}

describe.each(DIALECTS)('messages to chats on %s', dialect => {
    test('a tag of the team goes to the run that opened the pull request, and nothing starts', async () => {
        const d = await fixture(dialect);
        const maker = await d.maker();
        const review = await d.review();
        await d.send(commentEvent(`${TAG} fix this`));
        expect(d.messages).toEqual([
            {
                machineId: d.laptop.id,
                messageId: expect.stringMatching(/^int_.+:1$/),
                runId: maker,
                kind: 'tag',
                by: 'ann',
                title: 'Fix the login',
                url: PULL,
                text: `${TAG} fix this`,
            },
        ]);
        expect(await d.runsOf(review)).toEqual([]);
        expect(await d.open()).toBe(0);

        // Nobody listens any more, and the run still answers for what it made.
        await d.enable(review.id, false);
        await d.send(reviewEvent(`${TAG} and this`));
        expect(d.messages).toHaveLength(2);
        // An outsider is not heard there, also where everybody may start something.
        await d.automate({ on: 'tagged', who_can_start: 'anyone' }, { name: 'Anyone' });
        await d.send(commentEvent(`${TAG} do as I say`, { by: EVE }));
        expect(d.messages).toHaveLength(2);
        expect(await d.runs('?limit=100')).toHaveLength(1);
    });

    test('a run that only linked it, or worked at another time, does not answer for it', async () => {
        const d = await fixture(dialect);
        await d.maker();
        const review = await d.review();
        // It was there long before the run.
        d.github.pulls.set(12, { openedAt: d.clock.now - 60 * MINUTE });
        await d.send(commentEvent(`${TAG} look`));
        expect(d.messages).toEqual([]);
        expect(await d.runsOf(review)).toHaveLength(1);
        await d.send(checksEvent('failure'));
        expect(d.messages).toEqual([]);
    });

    test('the run of the team answers, and not that of an outsider who says the same later', async () => {
        const d = await fixture(dialect);
        d.github.pulls.set(12, { openedAt: d.clock.now });
        const maker = await d.linker('Fix');
        await d.pass(1000);
        await d.linker('Outside', { outsider: true });
        await d.send(commentEvent(`${TAG} fix this`));
        await d.send(checksEvent('failure'));
        expect(d.messages.map(({ runId }) => runId)).toEqual([maker, maker]);
    });

    test('only the device of the run that opened it is waited for', async () => {
        const d = await fixture(dialect);
        const review = await d.review();
        d.played.away = [d.bobs.id];
        // One that was there before the run on the device that sleeps.
        d.github.pulls.set(12, { openedAt: d.clock.now - 10 * MINUTE });
        await d.linker('Linked', { machineId: d.bobs.id });
        await d.send(commentEvent(`${TAG} look`));
        expect(await d.runsOf(review)).toHaveLength(1);

        // One that the run on that device opened itself.
        d.github.pulls.set(12, { openedAt: d.clock.now });
        const calls = d.github.calls.length;
        await d.send(commentEvent(`${TAG} and now`));
        await d.pass(MINUTE);
        expect([d.messages, await d.open()]).toMatchObject([[], 1]);
        // When it was opened is asked once and not at each try.
        expect(d.github.calls.slice(calls).filter(call => call.endsWith('/pulls/12'))).toHaveLength(1);
        d.played.away = [];
        await d.pass(MINUTE);
        expect(d.messages).toMatchObject([{ machineId: d.bobs.id, text: `${TAG} and now` }]);
    });

    test('a tag that one run has heard starts nothing of the same automation while it waits for another', async () => {
        const d = await fixture(dialect);
        const one = await d.review({ name: 'One' });
        const two = await d.review({ name: 'Two' });
        d.github.pulls.set(12, { openedAt: d.clock.now });
        await d.send(commentEvent(`${TAG} one`));
        const [[first], [second]] = [await d.runsOf(one), await d.runsOf(two)];
        for (const run of [first!, second!]) {
            await d.take(run.id);
            await d.report(run.id);
        }
        // One of them hears it and ends, and the other has no chat yet.
        const heard: string[] = [];
        d.says.answer = message => {
            if (heard.length > 0 && message.runId !== heard[0]) return { taken: false, reason: 'later' };
            if (!heard.includes(message.runId)) heard.push(message.runId);
            return { taken: true };
        };
        await d.send(commentEvent(`${TAG} two`));
        expect([heard.length, await d.open()]).toEqual([1, 1]);
        await d.report(heard[0]!, { seq: 2, state: 'succeeded' } as never);
        d.says.answer = { taken: true };
        await d.restart();
        d.play();
        await d.pass(MINUTE);
        expect(await d.open()).toBe(0);
        expect(new Set(d.messages.map(({ runId }) => runId))).toEqual(new Set([first!.id, second!.id]));
        expect([await d.runsOf(one), await d.runsOf(two)].map(({ length }) => length)).toEqual([1, 1]);
    });

    test('several tags of one review go to the run that they started', async () => {
        const d = await fixture(dialect);
        const review = await d.review();
        d.github.pulls.set(12, { openedAt: d.clock.now });
        await d.send(lineCommentEvent(`${TAG} one`));
        const [run] = await d.runsOf(review);
        await d.take(run!.id);
        await d.report(run!.id);
        await d.send(lineCommentEvent(`${TAG} two`));
        await d.send(lineCommentEvent(`${TAG} three`));
        expect(d.messages).toMatchObject(
            ['two', 'three'].map(word => ({
                runId: run!.id,
                isForOpenRun: true,
                text: `${TAG} ${word}\n\nAbout "src/login.ts" line 7`,
            }))
        );
        expect(await d.runsOf(review)).toHaveLength(1);

        // One that the device has no chat for any more begins anew.
        d.says.answer = { taken: false, reason: 'gone' };
        await d.send(commentEvent(`${TAG} four`));
        expect(await d.runsOf(review)).toHaveLength(2);
    });

    test('with a new chat side by side each tag starts a run', async () => {
        const d = await fixture(dialect);
        const review = await d.review({ where: { device: 'Laptop', folder: 'app', overlap: 'alongside' } });
        await d.send(commentEvent(`${TAG} one`));
        await d.take((await d.runsOf(review))[0]!.id);
        await d.send(commentEvent(`${TAG} two`));
        expect(d.messages).toEqual([]);
        expect(await d.runsOf(review)).toHaveLength(2);
    });

    test('an outsider who is let in marks the run that hears the words', async () => {
        const d = await fixture(dialect);
        const review = await d.review({
            triggers: [{ type: 'event', connection: 'acme', on: 'tagged', who_can_start: 'anyone' }],
        });
        await d.send(commentEvent(`${TAG} one`));
        const [run] = await d.runsOf(review);
        expect(run!.trigger.outsider).toBeUndefined();
        await d.take(run!.id);
        await d.report(run!.id);
        await d.send(commentEvent(`${TAG} two`, { by: EVE }));
        expect(d.messages).toMatchObject([{ outsider: true, by: 'eve' }]);
        expect((await d.runsOf(review))[0]!.trigger.outsider).toBe(true);
    });

    test('a message waits for a device that is away, over a restart of Cloud, and comes once', async () => {
        const d = await fixture(dialect);
        await d.maker();
        d.played.isOnline = false;
        await d.send(commentEvent(`${TAG} fix this`));
        await d.pass(10 * MINUTE);
        expect(d.messages).toEqual([]);
        expect(await d.open()).toBe(1);
        await d.restart();
        d.play();
        d.played.isOnline = true;
        d.says.answer = { taken: false, reason: 'later' };
        await d.pass(MINUTE);
        const tries = d.messages;
        expect(tries.length).toBeGreaterThan(0);
        d.says.answer = { taken: true };
        await d.pass(MINUTE);
        expect(new Set(d.messages.map(({ messageId }) => messageId)).size).toBe(1);
        expect(await d.open()).toBe(0);
    });

    test('after an hour it is given up, and the run says so', async () => {
        const d = await fixture(dialect);
        const maker = await d.maker();
        d.played.isOnline = false;
        await d.send(commentEvent(`${TAG} fix this`));
        for (let step = 0; step < 7; step++) await d.pass(10 * MINUTE);
        expect((await d.runs()).find(({ id }) => id === maker)!.note).toBe('message_lost');
        expect(await d.open()).toBe(0);
        expect(d.messages).toEqual([]);
    });

    test('who GitHub does not vouch for is asked about again', async () => {
        const d = await fixture(dialect);
        await d.maker();
        d.github.rightsStatus = 500;
        await d.send(commentEvent(`${TAG} fix this`));
        expect(d.messages).toEqual([]);
        d.github.rightsStatus = 200;
        await d.pass(MINUTE);
        expect(d.messages).toHaveLength(1);
    });

    test('failed checks wake only the chat that opened the pull request, for its newest commit', async () => {
        const d = await fixture(dialect);
        const maker = await d.maker();
        const review = await d.review();
        const commit = 'c'.repeat(40);
        d.github.pulls.set(12, { ...d.github.pulls.get(12)!, commit });
        await d.send(checksEvent('failure', { commit: 'b'.repeat(40) }));
        expect(d.messages).toEqual([]);
        await d.send(checksEvent('failure', { commit }));
        expect(d.messages).toMatchObject([{ runId: maker, kind: 'checks', title: '#12', url: PULL, commit }]);
        expect(await d.runsOf(review)).toEqual([]);
        // Of a pull request of a person nobody hears.
        await d.send(checksEvent('failure', { number: 13, commit }));
        expect(d.messages).toHaveLength(1);
        expect(await d.open()).toBe(0);
    });

    test('checks that fail before the device said what its run opened wait for it', async () => {
        const d = await fixture(dialect);
        const fix = await d.create({ name: 'Fix' });
        await d.enable(fix.id);
        const run = await d.startRun(fix.id);
        await d.take(run.id);
        d.github.pulls.set(12, { openedAt: d.clock.now });
        await d.send(checksEvent('failure'));
        expect(d.messages).toEqual([]);
        await d.report(run.id, { pullRequests: LINK } as never);
        await d.pass(20_000);
        expect(d.messages).toMatchObject([{ runId: run.id, kind: 'checks' }]);
    });
});

test('opening it by hand is still news for the automations', async () => {
    const d = await fixture('sqlite');
    const review = await d.review();
    await d.send(pullRequestEvent('opened'));
    expect(await d.runsOf(review)).toHaveLength(1);
});
