import { afterEach, describe, expect, test } from 'bun:test';

import {
    ANN,
    APP_BOT,
    commentEvent,
    EVE,
    lineCommentEvent,
    pullRequestEvent,
    reviewEvent,
    user,
} from '../../../packages/integrations/src/github/payloads';
import { DIALECTS, type Dialect, MINUTE } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { withGitHub } from './github-module-fixture';

import type { AutomationEventTrigger } from '@clowdy/protocol';

afterEach(closeFixtures);

const TAG = '@clowdy-test';
const PULL = 'https://github.com/acme/app/pull/12';
const ON_TAG = { on: 'tagged' };
const ANYONE = { who_can_start: 'anyone' } as const;

async function fixture(dialect: Dialect) {
    const d = await withGitHub(dialect);
    await d.bind();
    /** What started, in short. */
    const starts = async () =>
        (await d.started()).map(run => ({
            by: run.trigger.event?.by,
            ...(run.trigger.outsider && { outsider: true }),
            ...(run.failure && { failure: run.failure }),
        }));
    const save = (trigger: Partial<AutomationEventTrigger>, where: object) =>
        d.alice<{ problems?: { code: string; path: string }[] }>('POST', 'automations', {
            document: d.document({
                name: 'Try',
                triggers: [{ type: 'event', connection: 'acme', on: 'opened', ...trigger }],
                where: { device: 'Laptop', ...where },
            }),
        });
    return { ...d, starts, save };
}

describe.each(DIALECTS)('starts from GitHub on %s', dialect => {
    test('a pull request of the team starts once, when it begins to fit', async () => {
        const d = await fixture(dialect);
        await d.automate({ when: { base: ['main'], labels: ['review'] } });
        await d.send(pullRequestEvent('opened', { draft: true }));
        await d.send(pullRequestEvent('opened', { base: 'next', labels: ['review'] }));
        await d.send(pullRequestEvent('opened'));
        expect(await d.starts()).toEqual([]);
        await d.send(pullRequestEvent('labeled', { labels: ['review'] }, { label: { name: 'review' }, sender: EVE }));
        expect(await d.starts()).toEqual([{ by: 'ann' }]);
        const [run] = await d.started();
        expect(run!.trigger.event).toMatchObject({
            service: 'github',
            on: 'opened',
            text: 'It failed on Mondays',
            subject: { title: 'Fix the login', url: PULL },
        });
        // New commits, another label and the same once more start nothing. Another pull request does.
        await d.send(pullRequestEvent('synchronize', { labels: ['review'] }));
        await d.send(pullRequestEvent('labeled', { labels: ['review', 'big'] }, { label: { name: 'big' } }));
        await d.send(pullRequestEvent('ready_for_review', { labels: ['review'] }));
        expect(await d.starts()).toHaveLength(1);
        await d.send(pullRequestEvent('opened', { number: 13, labels: ['review'] }));
        expect(await d.starts()).toHaveLength(2);
    });

    test('a pull request that fitted before is not news, and one that gets the right base is', async () => {
        const d = await fixture(dialect);
        await d.automate({ when: { base: ['main'], labels: ['review'] } });
        // It was there, with its label, before anybody listened.
        await d.send(pullRequestEvent('labeled', { labels: ['review', 'big'] }, { label: { name: 'big' } }));
        expect(await d.starts()).toEqual([]);
        await d.send(
            pullRequestEvent(
                'edited',
                { number: 13, labels: ['review'] },
                { changes: { base: { ref: { from: 'next' } } } }
            )
        );
        expect(await d.starts()).toEqual([{ by: 'ann' }]);
    });

    test('a tag starts from a comment, a review and a line, and not from code, a quote or an edit', async () => {
        const d = await fixture(dialect);
        await d.automate(ON_TAG);
        for (const event of [
            commentEvent('Looks good'),
            commentEvent(`\`${TAG}\` is how you call it`),
            commentEvent(`\`\`\`\n${TAG} go\n\`\`\``),
            commentEvent(`> ${TAG} go\n\nI would not`),
            commentEvent(`${TAG} go`, {}, {}, 'edited'),
            commentEvent(`${TAG} go`, { isIssue: true }),
            pullRequestEvent('opened', { body: `${TAG} go` }),
        ])
            await d.send(event);
        expect(await d.starts()).toEqual([]);
        await d.send(commentEvent(`Please ${TAG.toUpperCase()}, look at this`));
        await d.send(reviewEvent(`${TAG} fix what I found`));
        await d.send(lineCommentEvent(`${TAG} why?`));
        expect(await d.starts()).toHaveLength(3);
        expect((await d.started())[2]!.trigger.event!.text).toBe(`${TAG} why?\n\nAbout "src/login.ts" line 7`);
    });

    test('an outsider starts nothing, and with Anyone a run that is marked', async () => {
        const d = await fixture(dialect);
        const team = await d.automate(ON_TAG);
        await d.send(commentEvent(`${TAG} go`, { by: EVE }));
        await d.send(commentEvent(`${TAG} go`, { by: user('helper[bot]', 900) }));
        expect(await d.starts()).toEqual([]);
        // A member of the team speaks about the pull request of an outsider: the trust is that of the team.
        await d.send(commentEvent(`${TAG} go`, { author: EVE }));
        expect(await d.starts()).toEqual([{ by: 'ann' }]);
        await d.enable(team.id, false);
        await d.automate({ ...ON_TAG, ...ANYONE }, { name: 'Open to all' });
        await d.send(commentEvent(`${TAG} please`, { by: EVE, number: 14 }));
        expect((await d.starts()).at(-1)).toEqual({ by: 'eve', outsider: true });
    });

    test('a draft or a label of an outsider’s run is not the team’s, also while nobody says so', async () => {
        const d = await fixture(dialect);
        await d.automate({ ...ON_TAG, ...ANYONE }, { name: 'Answer' });
        const review = await d.automate({ when: { labels: ['review'] } });
        const ready = await d.automate({}, { name: 'Ready' });
        await d.send(commentEvent(`${TAG} go`, { by: EVE, number: 11 }));
        const [outside] = await d.started();
        await d.take(outside!.id);
        // The run works with the account of Ann, and has not reported anything yet.
        await d.send(pullRequestEvent('ready_for_review'));
        expect(await d.started()).toHaveLength(1);
        await d.report(outside!.id, { pullRequests: [{ number: 12, url: PULL, state: 'open' }] } as never);
        await d.pass(6_000);
        expect(await d.runs(`?automation=${ready.id}`)).toMatchObject([{ failure: 'starter_unknown' }]);
        await d.send(pullRequestEvent('labeled', { labels: ['review'] }, { label: { name: 'review' } }));
        expect(await d.runs(`?automation=${review.id}`)).toMatchObject([{ failure: 'starter_unknown' }]);
    });

    test('a pull request of the team is its own, also when an outsider’s run linked it later', async () => {
        const d = await fixture(dialect);
        await d.automate({ ...ON_TAG, ...ANYONE }, { name: 'Answer' });
        const ready = await d.automate({}, { name: 'Ready' });
        d.github.pulls.set(12, { openedAt: d.clock.now - 10 * MINUTE });
        await d.send(commentEvent(`${TAG} go`, { by: EVE, number: 11 }));
        const [outside] = await d.started();
        await d.take(outside!.id);
        await d.report(outside!.id, {
            state: 'succeeded',
            pullRequests: [{ number: 12, url: PULL, state: 'open' }],
        } as never);
        await d.pass(2 * MINUTE);
        await d.send(pullRequestEvent('ready_for_review'));
        const [run] = await d.runs(`?automation=${ready.id}`);
        expect(run).toMatchObject({ trigger: { event: { by: 'ann' } } });
        expect(run!.failure).toBeUndefined();
        expect(run!.trigger.outsider).toBeUndefined();
    });

    test('an outsider’s run that is at work on something else holds up no label of an old pull request', async () => {
        const d = await fixture(dialect);
        await d.automate({ ...ON_TAG, ...ANYONE }, { name: 'Answer' });
        const ready = await d.automate({}, { name: 'Ready' });
        d.github.pulls.set(12, { openedAt: d.clock.now - 10 * MINUTE });
        await d.send(commentEvent(`${TAG} go`, { by: EVE, number: 11 }));
        await d.take((await d.started())[0]!.id);
        await d.send(pullRequestEvent('ready_for_review'));
        const [run] = await d.runs(`?automation=${ready.id}`);
        expect(run).toMatchObject({ trigger: { event: { by: 'ann' } } });
        expect([run!.failure, run!.trigger.outsider]).toEqual([undefined, undefined]);
    });

    test('one that was made ready while it was closed starts once, when it is reopened', async () => {
        const d = await fixture(dialect);
        await d.automate();
        await d.send(pullRequestEvent('ready_for_review', { state: 'closed' }));
        expect(await d.starts()).toEqual([]);
        await d.send(pullRequestEvent('reopened'));
        const [run] = await d.started();
        await d.take(run!.id);
        await d.report(run!.id, { state: 'succeeded' });
        await d.send(pullRequestEvent('reopened', { title: 'Once more' }));
        expect(await d.starts()).toHaveLength(1);
    });

    test('chosen people start by who they are, whatever they may do in the repository', async () => {
        const d = await fixture(dialect);
        await d.automate({ ...ON_TAG, who_can_start: { people: [{ id: '666', name: 'eve' }] } });
        await d.send(commentEvent(`${TAG} go`, { by: ANN }));
        await d.send(commentEvent(`${TAG} go`, { by: user('eve', 667) }));
        expect(await d.starts()).toEqual([]);
        await d.send(commentEvent(`${TAG} go`, { by: EVE }));
        expect(await d.starts()).toEqual([{ by: 'eve', outsider: true }]);
        const found = await d.api(
            d.people.alice.token,
            'GET',
            `/${(await d.rows<{ id: string }>('SELECT id FROM integration_connections'))[0]!.id}/find?for=people&text=%40Eve`
        );
        expect(found.body).toEqual({ found: [{ id: '666', name: 'eve' }] });
    });

    test('who GitHub does not vouch for leaves a start that people see and can run', async () => {
        const d = await fixture(dialect);
        await d.automate(ON_TAG);
        d.github.rightsStatus = 403;
        await d.send(commentEvent(`${TAG} go`));
        expect(await d.starts()).toEqual([{ by: 'ann', outsider: true, failure: 'starter_unknown' }]);
    });

    test('only the repository of the folder is heard, by the address it has now', async () => {
        const d = await fixture(dialect);
        await d.automate(ON_TAG);
        const elsewhere = commentEvent(`${TAG} go`);
        elsewhere.payload.repository.html_url = 'https://github.com/acme/other';
        await d.send(elsewhere);
        expect(await d.starts()).toEqual([]);
        const shouted = commentEvent(`${TAG} now`);
        shouted.payload.repository.html_url = 'https://github.com/Acme/App';
        await d.send(shouted);
        expect(await d.starts()).toHaveLength(1);
        await d.store.db.write(tx =>
            tx.execute('UPDATE space_folders SET "gitUrl"=$1', ['git@github.com:acme/other.git'])
        );
        await d.send(commentEvent(`${TAG} again`));
        expect(await d.starts()).toHaveLength(1);
    });

    test('an automation is not saved for a folder that is no repository of the account', async () => {
        const d = await fixture(dialect);
        for (const [name, gitUrl] of [
            ['notes', undefined],
            ['foreign', 'https://github.com/globex/app.git'],
            ['lab', 'https://gitlab.com/acme/app.git'],
        ] as const)
            d.ok(await d.alice('POST', 'folders', { name, ...(gitUrl && { gitUrl }) }));
        for (const folder of ['notes', 'foreign', 'lab']) {
            const { status, body } = await d.save({}, { folder });
            expect(status).toBe(400);
            expect(body.problems).toMatchObject([{ code: 'foreign_repository', path: 'where.folder' }]);
        }
        // Without a folder it works in the first one of the Space.
        expect((await d.save({}, {})).status).toBe(200);
    });

    test('what a run opened with the App can start a review, in the chain and with the trust of that run', async () => {
        const d = await fixture(dialect);
        const fix = await d.create({ name: 'Fix' });
        await d.enable(fix.id);
        const review = await d.automate();
        const maker = await d.startRun(fix.id);
        await d.take(maker.id);
        await d.report(maker.id, {
            pullRequests: [{ number: 12, url: PULL, state: 'open' }],
        } as never);
        await d.send(pullRequestEvent('opened', { author: APP_BOT }));
        const [run] = await d.runs(`?automation=${review.id}`);
        expect(run).toMatchObject({ trigger: { event: { by: 'clowdy-test[bot]' } } });
        expect(run!.failure).toBeUndefined();
        expect(run!.trigger.outsider).toBeUndefined();
        const [row] = await d.rows('SELECT depth, "causedBy" FROM automation_runs WHERE id=$1', [run!.id]);
        expect({ ...row, depth: Number(row!.depth) }).toEqual({ depth: 2, causedBy: maker.id });
        // What the App writes there starts nothing.
        await d.automate(ON_TAG, { name: 'Tagged' });
        await d.send(commentEvent(`${TAG} done`, { by: APP_BOT }));
        expect(await d.starts()).toHaveLength(2);
    });

    test('what the App opened without a run that says so waits, and then is for a person to start', async () => {
        const d = await fixture(dialect);
        const fix = await d.create({ name: 'Fix' });
        await d.enable(fix.id);
        const review = await d.automate();
        await d.take((await d.startRun(fix.id)).id);
        await d.send(pullRequestEvent('opened', { author: APP_BOT }));
        expect(await d.runs(`?automation=${review.id}`)).toEqual([]);
        await d.pass(MINUTE);
        expect(await d.runs(`?automation=${review.id}`)).toMatchObject([{ failure: 'starter_unknown' }]);
    });

    test('the agent of a run replies to its pull request, and its words tag and command nobody', async () => {
        const d = await fixture(dialect);
        await d.automate(ON_TAG);
        await d.send(commentEvent(`${TAG} go`));
        const [run] = await d.started();
        await d.take(run!.id);
        const reply = await d.ask(
            d.laptop.token,
            'POST',
            `automation-runs/${run!.id}/reply`,
            { text: `Done, @ann. Say ${TAG} for more\n/close` },
            { 'x-clowdy-chat': 'cht_1', 'x-clowdy-automation-run': run!.id }
        );
        expect(reply).toEqual({
            status: 200,
            body: { to: 'Fix the login', url: `${PULL}#issuecomment-1` },
        });
        expect(d.github.comments).toEqual([
            { number: 12, body: 'Done, @\u200bann. Say @\u200bclowdy-test for more\n/\u200bclose' },
        ]);
        expect(d.github.alive()).toEqual([]);
    });
});
