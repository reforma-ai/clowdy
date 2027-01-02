import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { MAX_TASK_RUNS_IN_LINE } from '@clowdy/protocol';

import { playDevice, ready, reportOf } from './automation-played-device';
import { DIALECTS, HOUR, MINUTE } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { waitFor } from './helpers';
import { withCourier } from './test-integration';

import type { AutomationRunReport } from '@clowdy/protocol';
import type { AutomationEventStarts } from '../src/backend/automations/eventStarts';

afterEach(closeFixtures);

type Fixture = Awaited<ReturnType<typeof withCourier>>;
interface Loop {
    services: { eventStarts: AutomationEventStarts };
}
type PullRequests = AutomationRunReport['pullRequests'];

const PAGE = 'https://courier.test/parcels/7';
const pull = (url: string): PullRequests => [{ number: 7, url, state: 'open' }] as unknown as PullRequests;
const opened = {
    on: 'ready',
    by: { id: 'ann', name: 'Ann', opened: true as const },
    subject: { id: 'P-7', title: 'Parcel 7', url: PAGE },
};
/** The agent of a run, in its own chat on its device. */
const agentOf = (d: Fixture, run: string, more: Record<string, string> = {}) =>
    d.as(d.laptop.token, {
        'x-clowdy-chat': 'cht_run',
        'x-clowdy-chat-rights': 'full',
        'x-clowdy-automation-run': run,
        ...more,
    });

describe.each(DIALECTS)('an automation starts from an event on %s', dialect => {
    test('an event that fits starts it with what people need to know', async () => {
        const d = await withCourier(dialect);
        const made = await d.automate({ when: { label: ['fragile', 'cold'], size: ['s'] } });
        expect(made.triggers[0]).toMatchObject({ type: 'event', connection: 'North depot', on: 'parcel' });
        await d.send({ facts: { label: ['heavy'], size: ['s'] } });
        await d.send({ facts: { label: ['cold'], size: [] } });
        await d.send({ on: 'ready' });
        // Nobody is asked about a person whose event starts nothing.
        expect(d.courier.asked).toEqual([]);
        expect(await d.started()).toEqual([]);

        await d.send({ facts: { label: ['heavy', 'cold'], size: ['s'] } });
        const [run] = await d.started();
        expect(run).toMatchObject({
            state: 'waiting_device',
            trigger: {
                type: 'event',
                event: {
                    service: 'courier',
                    connection: 'North depot',
                    on: 'parcel',
                    when: { label: ['fragile', 'cold'], size: ['s'] },
                    by: 'Ann',
                    text: 'Please pack it',
                    subject: { title: 'Parcel 1', url: 'https://courier.test/parcels/1' },
                },
            },
        });
        expect(run!.trigger.by).toBeUndefined();
        expect(run!.trigger.outsider).toBeUndefined();
        expect(d.courier.asked).toEqual(['ann']);
    });

    test('a change starts it when it begins to fit, and a part of the event that is missing fits nothing', async () => {
        const d = await withCourier(dialect);
        await d.automate({ when: { label: ['cold'] } });
        await d.send({ facts: { label: ['cold', 'heavy'] }, before: { label: ['cold'] } });
        await d.send({ facts: {} });
        expect(await d.started()).toEqual([]);
        await d.send({ facts: { label: ['cold'] }, before: { label: [] } });
        expect(await d.started()).toHaveLength(1);
    });

    test('a document names a connection and what its service is described with', async () => {
        const d = await withCourier(dialect);
        const check = async (trigger: object) =>
            d.ok(
                await d.alice('POST', 'automations/check', {
                    document: d.document({
                        triggers: [{ type: 'event', connection: 'north DEPOT', on: 'parcel', ...trigger } as never],
                    }),
                })
            );
        const codes = async (trigger: object) =>
            (await check(trigger)).problems.map(({ code }: { code: string }) => code);
        expect(await codes({})).toEqual([]);
        expect(await codes({ connection: d.connection.id })).toEqual([]);
        expect(await codes({ connection: 'South depot' })).toEqual(['unknown_connection']);
        expect(await codes({ on: 'lost' })).toEqual(['unknown_event']);
        expect(await codes({ when: { colour: ['red'] } })).toEqual(['unknown_field']);
        expect(await codes({ on: 'message' })).toEqual(['required']);
        expect(await codes({ on: 'message', when: { room: [{ id: 'r1', name: 'Bay' }] } })).toEqual([]);
        expect(await check({ who_can_start: 'anyone' })).toMatchObject({
            ok: true,
            warnings: [{ code: 'anyone_can_start' }],
        });
    });

    test('the team is who the service says it is, and no answer is a start that did not happen', async () => {
        const d = await withCourier(dialect);
        await d.automate();
        await d.send({ by: { id: 'eve', name: 'Eve' } });
        expect(await d.started()).toEqual([]);

        for (const onTeam of [
            async () => {
                throw new Error('503');
            },
            async () => 'yes' as unknown as boolean,
        ]) {
            d.courier.onTeam = onTeam;
            await d.send({ subject: { id: crypto.randomUUID(), title: 'Parcel' } });
        }
        d.courier.onTeam = undefined;
        await d.send({ by: undefined });
        const runs = await d.started();
        expect(runs).toHaveLength(3);
        for (const run of runs)
            expect(run).toMatchObject({ state: 'failed', failure: 'starter_unknown', trigger: { outsider: true } });
        // A person decides, and what it works on is still from somebody nobody knows.
        const again = d.ok(await d.alice('POST', `automation-runs/${runs[0]!.id}/again`, {}));
        expect(again).toMatchObject({
            state: 'waiting_device',
            trigger: { type: 'manual', againOf: runs[0]!.id, outsider: true, event: { subject: { title: 'Parcel' } } },
        });
    });

    test('a service that does not answer in time is no answer', async () => {
        const d = await withCourier(dialect, { callMs: 50 });
        await d.automate();
        d.courier.onTeam = () => new Promise(() => undefined);
        await d.send();
        expect(await d.started()).toMatchObject([{ failure: 'starter_unknown' }]);
    });

    test('chosen people start it and nobody else, and anyone means anyone', async () => {
        const d = await withCourier(dialect);
        await d.automate({ who_can_start: { people: [{ id: 'guest', name: 'Guest' }] } });
        await d.send();
        expect(await d.started()).toEqual([]);
        await d.send({ by: { id: 'guest', name: 'Renamed since' } });
        expect(await d.started()).toMatchObject([
            { state: 'waiting_device', trigger: { outsider: true, event: { by: 'Renamed since' } } },
        ]);

        await d.automate({ who_can_start: 'anyone' }, { name: 'Open' });
        await d.send({ subject: { id: 'P-2', title: 'Parcel 2' }, by: { id: 'eve', name: 'Eve' } });
        await d.send({ subject: { id: 'P-3', title: 'Parcel 3' }, by: undefined });
        await d.send({ subject: { id: 'P-4', title: 'Parcel 4' } });
        const open = (await d.started()).filter(({ automation }) => automation.name === 'Open');
        expect(open.map(({ trigger }) => trigger.outsider)).toEqual([true, true, undefined]);
    });

    test('a trigger that lets somebody in wins over an earlier one that does not', async () => {
        const d = await withCourier(dialect);
        const trigger = { type: 'event' as const, connection: 'North depot', on: 'parcel' };
        await d.automate({}, { triggers: [trigger, { ...trigger, who_can_start: 'anyone' }] });
        await d.send({ by: { id: 'eve', name: 'Eve' } });
        d.courier.onTeam = async () => {
            throw new Error('503');
        };
        await d.send({ subject: { id: 'P-2', title: 'Parcel 2' } });
        expect((await d.started()).map(({ state }) => state)).toEqual(['waiting_device', 'waiting_device']);
    });

    test('what the connection itself writes starts nothing, and an event can count once for its subject', async () => {
        const d = await withCourier(dialect);
        await d.automate({ on: 'ready' });
        await d.send({ on: 'ready', by: { id: 'bot', name: 'Clowdy', isOwn: true } });
        expect(await d.started()).toEqual([]);
        await d.send({ on: 'ready' });
        await d.send({ on: 'ready', text: 'Again' });
        expect(await d.started()).toHaveLength(1);
        await d.send({ on: 'ready', subject: { id: 'P-2', title: 'Parcel 2' } });
        expect(await d.started()).toHaveLength(2);
    });

    test('a restart between the event and its start loses nothing and starts nothing twice', async () => {
        const d = await withCourier(dialect);
        await d.automate();
        // Cloud stops after it said yes to the service, while it asks about the person.
        let answer = (_: boolean) => undefined as void;
        d.courier.onTeam = () => new Promise(resolve => void (answer = resolve));
        expect((await d.deliver(JSON.stringify(d.eventOf()))).status).toBe(200);
        await waitFor(() => d.courier.asked.length === 1, 'the question about the person');
        const stopping = d.restart();
        answer(true);
        await stopping;
        d.courier.onTeam = undefined;
        await d.settle();
        expect(await d.started()).toMatchObject([{ state: 'waiting_device', trigger: { event: { by: 'Ann' } } }]);
        await d.restart();
        await d.settle();
        expect(await d.started()).toHaveLength(1);
    });

    test('a fault of Cloud is tried again, and events about other things go on', async () => {
        const d = await withCourier(dialect);
        await d.automate();
        await d.deliver(JSON.stringify(d.eventOf()));
        await d.store.db.write(tx => tx.execute(`UPDATE integration_events SET event='{' WHERE "tryAt" IS NOT NULL`));
        await d.settle();
        await d.send({ subject: { id: 'P-2', title: 'Parcel 2' } });
        expect((await d.started()).map(({ trigger }) => trigger.event!.subject.title)).toContain('Parcel 2');
        await d.store.db.write(tx =>
            tx.execute(`UPDATE integration_events SET event=$1 WHERE "tryAt" IS NOT NULL`, [
                JSON.stringify({ id: 'x', ...d.eventOf() }),
            ])
        );
        const before = (await d.started()).length;
        await d.pass(MINUTE);
        expect((await d.started()).length - before).toBeLessThanOrEqual(1);
        expect(await d.rows('SELECT 1 FROM integration_events WHERE "tryAt" IS NOT NULL')).toEqual([]);
    });

    test('a newer event about the same subject takes the place of the run, and the line is the same as for tasks', async () => {
        const d = await withCourier(dialect);
        await d.automate({}, { where: { device: 'Laptop', overlap: 'cancel' } });
        await d.send();
        await d.send({ text: 'Newer' });
        await d.send({ subject: { id: 'P-2', title: 'Parcel 2' } });
        expect((await d.started()).map(({ state, failure }) => failure ?? state)).toEqual([
            'replaced',
            'waiting_device',
            'waiting_device',
        ]);

        await d.automate({ on: 'parcel', when: { label: ['cold'] } }, { name: 'Long' });
        await d.store.db.write(async tx => {
            const [long] = await tx.all<{ id: string }>(`SELECT id FROM automations WHERE name='Long'`);
            for (let at = 0; at < MAX_TASK_RUNS_IN_LINE; at++)
                await tx.execute(
                    `INSERT INTO automation_runs (id,"spaceId","automationId",position,name,version,"machineId",state,"triggerType","plannedAt","stepsTotal","deviceSeq","createdAt",revision)
                     VALUES ($1,$2,$3,$4,'Long',1,$5,'queued','event',1,1,0,1,1)`,
                    [`atr_${at}`, d.space.id, long!.id, 1000 + at, d.laptop.id]
                );
            await tx.execute('UPDATE automation_spaces SET runs=5000');
        });
        await d.send({ facts: { label: ['cold'] } });
        const long = (await d.started()).filter(
            ({ automation, createdAt }) => automation.name === 'Long' && createdAt > 1
        );
        expect(long).toMatchObject([{ failure: 'line_full' }]);
    });

    test('events about one subject wait for the first one and keep nobody busy meanwhile', async () => {
        const d = await withCourier(dialect);
        const made = await d.create({ name: 'By hand' });
        await d.automate({ on: 'ready' }, { name: 'Next' });
        const first = await d.startRun(made.id);
        await d.take(first.id);
        await d.send(opened);
        await d.send({ ...opened, text: 'Second' });
        const { eventStarts } = (d.server.automationRunner as unknown as Loop).services;
        expect(await d.store.db.read(tx => eventStarts.due(tx))).toEqual({
            connections: [],
            nextAt: d.clock.now + 5_000,
        });
        await d.pass(MINUTE);
        expect(await d.rows('SELECT 1 FROM integration_events WHERE "tryAt" IS NOT NULL')).toEqual([]);
    });

    test('events that are due and that nobody can work on do not turn into a loop without a pause', async () => {
        const d = await withCourier(dialect);
        const { eventStarts } = (d.server.automationRunner as unknown as Loop).services;
        const work = spyOn(eventStarts, 'work');
        spyOn(eventStarts, 'due').mockImplementation(async () => ({
            connections: [d.connection.id],
            nextAt: undefined,
        }));
        d.server.automationRunner.wake();
        await Bun.sleep(300);
        expect(work.mock.calls.length).toBeGreaterThan(0);
        expect(work.mock.calls.length).toBeLessThan(4);
    });

    test('another connection with the name of one that is gone is a change, with the account it is of', async () => {
        const d = await withCourier(dialect);
        const made = await d.automate();
        d.ok(await d.call(d.people.alice.token, 'DELETE', `/${d.connection.id}`));
        const swap = async (fields: object) => {
            const next = await d.connect({ name: 'North depot', fields: { token: 'other', ...fields } });
            const { version, document } = await d.get(made.id);
            document.triggers = [{ type: 'event', connection: 'North depot', on: 'parcel' }];
            return {
                next,
                saved: d.ok(await d.agent('PUT', `automations/${made.id}`, { baseVersion: version, document })),
            };
        };
        const { next, saved } = await swap({ depot: 'Thieves' });
        expect(saved.verifiedVersion).toBe(1);
        const connectionOf = ({ changes }: { changes: { fields: object[] }[] }) => changes.map(({ fields }) => fields);
        expect(connectionOf(saved)).toEqual([
            [{ field: 'connection', from: 'North depot', to: 'North depot (Thieves)' }],
        ]);
        expect(
            connectionOf(d.ok(await d.alice('GET', `automations/${made.id}/changes?from=1&to=${saved.version}`)))
        ).toEqual(connectionOf(saved));

        // The account can have the same name too. Then only the ID tells them apart.
        d.ok(await d.call(d.people.alice.token, 'DELETE', `/${next.id}`));
        const again = await swap({ depot: 'North depot' });
        expect(connectionOf(again.saved)).toEqual([
            [
                {
                    field: 'connection',
                    from: `North depot ${d.connection.id}`,
                    to: `North depot ${again.next.id}`,
                },
            ],
        ]);
    });

    test('a connection that is gone starts nothing, is said at the automation, and a start by hand works', async () => {
        const d = await withCourier(dialect);
        const made = await d.automate();
        expect(made.problem).toBeUndefined();
        const before = d.ok(await d.alice('GET', 'automations/revision'));
        d.ok(await d.call(d.people.alice.token, 'DELETE', `/${d.connection.id}`));
        expect(d.ok(await d.alice('GET', 'automations/revision')).automations).toBeGreaterThan(before.automations);
        expect(await d.get(made.id)).toMatchObject({
            problem: 'connection_missing',
            problems: [{ code: 'unknown_connection' }],
            triggers: [{ connection: 'North depot' }],
        });
        expect((await d.startRun(made.id)).state).toBe('waiting_device');
        // One with the same name is another connection until somebody says so.
        const next = await d.connect();
        await d.deliver(JSON.stringify(d.eventOf()), { id: next.id });
        await d.settle();
        expect(await d.started()).toHaveLength(1);
        expect((await d.get(made.id)).problem).toBe('connection_missing');
    });

    test('a condition that cannot be read starts nothing and is said at the automation', async () => {
        const d = await withCourier(dialect);
        const made = await d.automate({ on: 'message', when: { room: [{ id: 'r1', name: 'Bay' }] } });
        for (const conditions of [
            '{}',
            '{',
            '{"room":[]}',
            '{"room":["r1"],"colour":["red"]}',
            '{"room":[1]}',
            'null',
        ]) {
            await d.store.db.write(tx =>
                tx.execute('UPDATE automation_event_triggers SET conditions=$1, broken=0', [conditions])
            );
            await d.send({
                on: 'message',
                facts: { room: ['r1'], colour: ['red'] },
                subject: { id: conditions, title: 'Chat' },
            });
            expect(await d.started()).toEqual([]);
            expect((await d.get(made.id)).problem).toBe('trigger_broken');
        }
        await d.enable(made.id, false);
        await d.enable(made.id);
        await d.send({ on: 'message', facts: { room: ['r1'] } });
        expect(await d.started()).toHaveLength(1);
        expect((await d.get(made.id)).problem).toBeUndefined();
    });

    test('a Space that went to another Organization does not hear the services of the old one', async () => {
        const d = await withCourier(dialect);
        const made = await d.automate();
        const other = await d.store.db.write(tx => d.store.createTeam(tx, d.admin.principal, 'Elsewhere', d.user.id));
        await d.store.db.write(tx => tx.execute('UPDATE spaces SET "teamId"=$1 WHERE id=$2', [other.id, d.space.id]));
        await d.send();
        expect(await d.rows('SELECT 1 FROM automation_runs')).toEqual([]);
        expect(made.enabled).toBe(true);
    });

    describe('trust and loops', () => {
        test('what the run of an outsider makes is an outsider’s: its tasks and what it opens in the service', async () => {
            const d = await withCourier(dialect);
            await d.automate({ who_can_start: 'anyone' });
            await d.automate({ on: 'ready' }, { name: 'Team' });
            await d.automate({}, { name: 'Board', triggers: [{ type: 'task', when: { status: ['To do'] } }] });
            await d.send({ by: { id: 'eve', name: 'Eve' } });
            const [run] = await d.started();
            await d.take(run!.id);
            d.ok(await agentOf(d, run!.id)('POST', 'tasks', { title: 'From outside', status: 'To do' }));
            expect((await d.started()).at(-1)).toMatchObject({
                automation: { name: 'Board' },
                trigger: { outsider: true, causedBy: run!.id },
            });

            // It opens one with the account of Ann, who is on the team.
            await d.report(run!.id, { pullRequests: pull(PAGE) });
            await d.send(opened);
            expect((await d.started()).filter(({ automation }) => automation.name === 'Team')).toMatchObject([
                { failure: 'starter_unknown', trigger: { outsider: true } },
            ]);
            expect(d.courier.asked).toEqual(['eve']);
            await d.automate(
                { on: 'ready', who_can_start: { people: [{ id: 'ann', name: 'Ann' }] } },
                { name: 'Ann only' }
            );
            await d.send({ ...opened, text: 'Once more' });
            expect((await d.started()).filter(({ automation }) => automation.name === 'Ann only')).toMatchObject([
                { failure: 'starter_unknown' },
            ]);
        });

        test('what a run opens goes on with its chain, and the chain ends', async () => {
            const d = await withCourier(dialect);
            const made = await d.create({ name: 'By hand' });
            await d.automate({ on: 'ready' }, { name: 'Next' });
            const first = await d.startRun(made.id);
            await d.take(first.id);
            await d.report(first.id, { pullRequests: pull(`${PAGE.toUpperCase().replace('HTTPS', 'https')}/`) });
            await d.send(opened);
            const next = (await d.started()).at(-1)!;
            expect(next).toMatchObject({
                automation: { name: 'Next' },
                trigger: { causedBy: first.id },
                state: 'waiting_device',
            });
            expect(next.trigger.outsider).toBeUndefined();

            await d.store.db.write(tx => tx.execute('UPDATE automation_runs SET depth=5 WHERE id=$1', [first.id]));
            await d.send({ ...opened, subject: { ...opened.subject, id: 'P-8' } });
            expect((await d.started()).at(-1)).toMatchObject({ failure: 'chain_limit' });
        });

        test('an event that is faster than the report of the run waits for it', async () => {
            const d = await withCourier(dialect);
            const made = await d.create({ name: 'By hand' });
            await d.automate({ on: 'ready' }, { name: 'Next' });
            const first = await d.startRun(made.id);
            await d.take(first.id);
            await d.send(opened);
            expect(await d.started()).toHaveLength(1);
            await d.report(first.id, { pullRequests: pull(PAGE) });
            await d.pass(6_000);
            expect((await d.started()).at(-1)!.trigger).toMatchObject({ causedBy: first.id });

            // Nobody says that the next one is theirs, and no outsider is about: Ann did it herself.
            await d.send({ ...opened, subject: { id: 'P-9', title: 'Parcel 9', url: `${PAGE}9` } });
            expect(await d.started()).toHaveLength(2);
            await d.pass(MINUTE);
            const own = (await d.started()).at(-1)!;
            expect(own.trigger.event!.subject.title).toBe('Parcel 9');
            expect(own.trigger.causedBy).toBeUndefined();
            expect(own.trigger.outsider).toBeUndefined();
        });

        test('what an outsider’s run opened keeps its mark when somebody of the team writes about it', async () => {
            const d = await withCourier(dialect);
            await d.automate({ who_can_start: 'anyone' });
            await d.automate({ on: 'ready' }, { name: 'Team' });
            await d.send({ by: { id: 'eve', name: 'Eve' } });
            const [run] = await d.started();
            await d.take(run!.id);
            const label = { ...opened, by: { id: 'ann', name: 'Ann' } };
            // The event can be faster than the report of the run.
            await d.send(label);
            expect(await d.started()).toHaveLength(1);
            await d.report(run!.id, { pullRequests: pull(PAGE) });
            await d.pass(6_000);
            expect((await d.started()).at(-1)).toMatchObject({
                automation: { name: 'Team' },
                state: 'waiting_device',
                trigger: { outsider: true, causedBy: run!.id },
            });
        });

        test('events about what a run opened go on with its chain, and a person begins a new one', async () => {
            const d = await withCourier(dialect);
            const made = await d.create({ name: 'By hand' });
            await d.automate({}, { name: 'Next' });
            const first = await d.startRun(made.id);
            await d.take(first.id);
            await d.report(first.id, { pullRequests: pull(PAGE) });
            const about = { subject: opened.subject };
            for (let at = 0; at < 8; at++) {
                d.clock.now += 1000;
                await d.send({ ...about, text: `Comment ${at}` });
            }
            const next = (await d.started()).filter(({ automation }) => automation.name === 'Next');
            expect(next.map(({ state, failure }) => failure ?? state)).toEqual([
                'waiting_device',
                'waiting_device',
                'waiting_device',
                'queued',
                'chain_limit',
                'chain_limit',
                'chain_limit',
                'chain_limit',
            ]);
            d.clock.now += 1000;
            d.ok(await d.alice('POST', `automation-runs/${next.at(-1)!.id}/again`, {}));
            d.clock.now += 1000;
            await d.send({ ...about, text: 'One more' });
            expect((await d.started()).at(-1)!.failure).toBeUndefined();
        });

        test('what an outsider’s run only says to have opened stops the team no longer than it works', async () => {
            const d = await withCourier(dialect);
            await d.automate({ who_can_start: 'anyone' });
            await d.automate({ on: 'ready' }, { name: 'Team' });
            await d.send({ by: { id: 'eve', name: 'Eve' } });
            const [run] = await d.started();
            await d.take(run!.id);
            await d.report(run!.id, { pullRequests: pull(PAGE) });
            await d.send(opened);
            expect((await d.started()).at(-1)).toMatchObject({ failure: 'starter_unknown' });

            await d.report(run!.id, { seq: 2, state: 'succeeded', pullRequests: pull(PAGE) });
            await d.store.db.write(tx =>
                tx.execute('UPDATE automation_runs SET "finishedAt"=$2 WHERE id=$1', [run!.id, d.clock.now])
            );
            d.clock.now += 2 * MINUTE;
            // It was opened while the run worked, and only its event is late.
            await d.send({ ...opened, at: d.clock.now - 2 * MINUTE });
            expect((await d.started()).at(-1)).toMatchObject({ failure: 'starter_unknown' });
            await d.send({ ...opened, at: d.clock.now, text: 'Opened later' });
            const own = (await d.started()).at(-1)!;
            expect(own).toMatchObject({ automation: { name: 'Team' }, state: 'waiting_device' });
            expect(own.trigger.outsider).toBeUndefined();
        });

        test('a chain goes on from the last run that was not refused, and begins anew after a quiet hour', async () => {
            const d = await withCourier(dialect);
            const made = await d.create({ name: 'By hand' });
            await d.automate({}, { name: 'Next' });
            const first = await d.startRun(made.id);
            await d.take(first.id);
            await d.report(first.id, { pullRequests: pull(PAGE) });
            const change = (id: string, sets: string) =>
                d.store.db.write(tx => tx.execute(`UPDATE automation_runs SET ${sets} WHERE id=$1`, [id]));
            await change(first.id, `depth=5, state='succeeded', "finishedAt"=${d.clock.now}`);
            const send = async () => {
                d.clock.now += 1000;
                await d.send({ subject: opened.subject, text: crypto.randomUUID() });
                return (await d.started()).at(-1)!;
            };
            expect((await send()).failure).toBe('chain_limit');
            d.clock.now += 50 * MINUTE;
            expect((await send()).failure).toBe('chain_limit');
            // The refused ones are newer, and do not count.
            d.clock.now += 10 * MINUTE;
            const anew = await send();
            expect(anew.failure).toBeUndefined();
            expect(anew.trigger.causedBy).toBeUndefined();

            // One that works is not quiet, however long it takes.
            await d.take(anew.id);
            await change(anew.id, 'depth=5');
            d.clock.now += 2 * HOUR;
            expect((await send()).failure).toBe('chain_limit');
        });

        test('what somebody writes waits ten seconds for an outsider’s run, and what is opened a minute', async () => {
            const d = await withCourier(dialect);
            await d.automate(
                { who_can_start: 'anyone' },
                {
                    triggers: [
                        {
                            type: 'event',
                            connection: 'North depot',
                            on: 'parcel',
                            who_can_start: 'anyone',
                            when: { label: ['outside'] },
                        },
                    ],
                }
            );
            await d.automate({ on: 'ready' }, { name: 'Team' });
            await d.send({ by: { id: 'eve', name: 'Eve' }, facts: { label: ['outside'] } });
            await d.take((await d.started())[0]!.id);
            const team = async () => (await d.started()).filter(({ automation }) => automation.name === 'Team');
            await d.send({ ...opened, by: { id: 'ann', name: 'Ann' } });
            await d.send({ ...opened, subject: { id: 'P-8', title: 'Parcel 8', url: `${PAGE}8` } });
            await d.pass(6_000);
            expect(await team()).toEqual([]);
            await d.pass(5_000);
            expect(await team()).toMatchObject([{ state: 'waiting_device' }]);
            await d.pass(40_000);
            expect(await team()).toHaveLength(1);
            await d.pass(15_000);
            expect((await team()).at(-1)).toMatchObject({ failure: 'starter_unknown' });
        });

        test('a question of an outsider’s run does not stop the team', async () => {
            const d = await withCourier(dialect);
            await d.automate({ who_can_start: 'anyone' });
            await d.automate({ on: 'ready' }, { name: 'Team' });
            await d.send({ by: { id: 'eve', name: 'Eve' } });
            const [run] = await d.started();
            await d.take(run!.id);
            await d.report(run!.id, {
                state: 'waiting_user',
                wait: { questionId: 'q1', question: 'Which?', since: d.clock.now } as never,
            });
            await d.send(opened);
            const own = (await d.started()).at(-1)!;
            expect(own).toMatchObject({ automation: { name: 'Team' }, state: 'waiting_device' });
            expect(own.trigger.outsider).toBeUndefined();
        });

        test('a run in the chat of an outsider’s run is an outsider’s too', async () => {
            const d = await withCourier(dialect);
            const device = await playDevice(d.c, (rest, body) => {
                if (rest.endsWith('/readiness')) return ready;
                if (rest.endsWith('/start')) return { taken: true, report: reportOf(body.runId) };
                return { reports: [], unreadable: [], unknown: [], stopped: [] };
            });
            const where = { device: 'Laptop', chat: 'same' as const };
            await d.automate({ who_can_start: 'anyone' }, { where });
            const starts = () => device.asked('/start');
            const send = async (id: string, by: string, count: number) => {
                await d.deliver(
                    JSON.stringify(
                        d.eventOf({ by: { id: by, name: by }, subject: { id, title: id }, text: `${by} ${count}` })
                    )
                );
                await waitFor(() => starts().length === count, `start ${count}`);
                // It ends, so the next one finds a place.
                await d.report(starts()[count - 1]!.body.runId, { seq: 9, state: 'succeeded' });
            };
            await send('P-1', 'ann', 1);
            await send('P-1', 'eve', 2);
            await send('P-1', 'ann', 3);
            await send('P-1', 'ann', 4);
            await send('P-2', 'ann', 5);
            expect(starts().map(({ body }) => body.trigger.event.outsider)).toEqual([
                undefined,
                true,
                true,
                true,
                undefined,
            ]);
            expect((await d.started()).map(({ trigger }) => trigger.outsider)).toEqual([
                undefined,
                true,
                true,
                true,
                undefined,
            ]);
        });

        test('while an outsider’s run works, something opened by nobody known is not the team’s', async () => {
            const d = await withCourier(dialect);
            await d.automate({ who_can_start: 'anyone' });
            await d.automate({ on: 'ready' }, { name: 'Team' });
            await d.send({ by: { id: 'eve', name: 'Eve' } });
            await d.take((await d.started())[0]!.id);
            await d.send(opened);
            await d.pass(MINUTE);
            expect((await d.started()).at(-1)).toMatchObject({
                automation: { name: 'Team' },
                failure: 'starter_unknown',
            });
        });
    });

    describe('replies', () => {
        const reply = (d: Fixture, run: string, text = 'Packed', as = agentOf(d, run)) =>
            as('POST', `automation-runs/${run}/reply`, { text });

        test('an agent of the run replies where it came from, and nobody else does', async () => {
            const d = await withCourier(dialect);
            await d.automate();
            await d.send();
            await d.send({ subject: { id: 'P-2', title: 'Parcel 2' } });
            const [run, other] = await d.started();
            expect((await reply(d, run!.id)).status).toBe(403);
            await d.take(run!.id);
            await d.take(other!.id);
            expect(await reply(d, run!.id)).toEqual({
                status: 200,
                body: { to: 'Parcel 1', url: 'https://courier.test/replies/1' },
            });
            expect(d.courier.replies).toEqual([
                { text: 'Packed', subject: 'P-1', place: { depot: 'north' }, token: 'courier-secret-token' },
            ]);
            expect((await reply(d, run!.id, 'x', agentOf(d, other!.id))).status).toBe(403);
            expect((await reply(d, run!.id, 'x', d.agent)).status).toBe(403);
            expect((await reply(d, run!.id, 'x', d.alice)).status).toBe(403);
            const elsewhere = d.as(d.bobs.token, { 'x-clowdy-chat': 'c', 'x-clowdy-automation-run': run!.id });
            expect((await reply(d, run!.id, 'x', elsewhere)).status).toBe(403);
            expect((await reply(d, run!.id, '  ')).status).toBe(400);
            expect(d.courier.replies).toHaveLength(1);
        });

        test('it says so when the service refuses or is gone', async () => {
            const d = await withCourier(dialect);
            await d.automate();
            await d.send();
            const [run] = await d.started();
            await d.take(run!.id);
            d.courier.reply = async () => ({ url: 'javascript:alert(1)' });
            expect((await reply(d, run!.id)).body).toEqual({ to: 'Parcel 1' });
            d.courier.reply = async () => {
                throw new Error('courier-secret-token');
            };
            expect(await reply(d, run!.id, 'Sent')).toMatchObject({
                status: 409,
                body: { reason: 'service_refused', message: 'The service could not be reached' },
            });
            d.ok(await d.call(d.people.alice.token, 'DELETE', `/${d.connection.id}`));
            expect((await reply(d, run!.id)).body.reason).toBe('connection_missing');
        });

        test('words that may have been posted are not posted again for the same run', async () => {
            const d = await withCourier(dialect, { callMs: 50 });
            await d.automate();
            await d.send();
            await d.send({ subject: { id: 'P-2', title: 'Parcel 2' } });
            const [run, other] = await d.started();
            await d.take(run!.id);
            await d.take(other!.id);
            d.courier.reply = () => new Promise(() => undefined);
            expect((await reply(d, run!.id)).body).toMatchObject({
                reason: 'service_refused',
                message: expect.stringContaining('may have been posted'),
            });
            d.courier.reply = undefined;
            await d.pass(HOUR);
            expect((await reply(d, run!.id, ' Packed ')).body).toMatchObject({
                reason: 'service_refused',
                message: expect.stringContaining('may have been posted'),
            });
            expect(d.courier.replies).toHaveLength(1);
            expect((await reply(d, run!.id, 'Packed, once more')).status).toBe(200);
            expect((await reply(d, other!.id)).status).toBe(200);
            // A service that said no has posted nothing, so the same words can go again.
            d.courier.reply = async () => {
                throw new Error('503');
            };
            expect((await reply(d, run!.id, 'Later')).status).toBe(409);
            d.courier.reply = undefined;
            expect((await reply(d, run!.id, 'Later')).status).toBe(200);
        });

        test('the same words again within minutes get the first answer and are posted once', async () => {
            const d = await withCourier(dialect);
            await d.automate();
            await d.send();
            const [run] = await d.started();
            await d.take(run!.id);
            let count = 0;
            d.courier.reply = async () => {
                await Bun.sleep(50);
                return { url: `https://courier.test/replies/${++count}` };
            };
            const first = { to: 'Parcel 1', url: 'https://courier.test/replies/1' };
            // One of them comes while the other is on its way.
            const both = await Promise.all([reply(d, run!.id), reply(d, run!.id)]);
            expect(both.map(({ body }) => body)).toEqual([first, first]);
            await d.pass(4 * MINUTE);
            expect((await reply(d, run!.id)).body).toEqual(first);
            expect(d.courier.replies).toHaveLength(1);
            await d.pass(2 * MINUTE);
            expect((await reply(d, run!.id)).body.url).toBe('https://courier.test/replies/2');
        });

        test('a run that was stopped replies no more, and one that came to its end still does', async () => {
            const d = await withCourier(dialect);
            await d.automate();
            await d.send();
            await d.send({ subject: { id: 'P-2', title: 'Parcel 2' } });
            await d.send({ subject: { id: 'P-3', title: 'Parcel 3' } });
            const [run, lost, ended] = await d.started();
            for (const { id } of [run!, lost!, ended!]) await d.take(id);
            d.ok(await d.alice('POST', `automation-runs/${run!.id}/cancel`, {}));
            expect((await reply(d, run!.id)).body.reason).toBe('run_state');
            await d.store.db.write(tx =>
                tx.execute(
                    `UPDATE automation_runs SET state='failed', failure='access_lost', "finishedAt"=1 WHERE id=$1`,
                    [lost!.id]
                )
            );
            expect((await reply(d, lost!.id)).body.reason).toBe('run_state');
            await d.report(ended!.id, { state: 'succeeded' });
            expect((await reply(d, ended!.id)).status).toBe(200);
            expect(d.courier.replies).toHaveLength(1);
        });

        test('the reply of a run about a task is a comment there, and a run about nothing has nowhere to reply', async () => {
            const d = await withCourier(dialect);
            await d.automate(
                {},
                { name: 'Board', triggers: [{ type: 'task', when: { status: ['To do'] } }, { type: 'manual' }] }
            );
            const task = d.ok(await d.alice('POST', 'tasks', { title: 'A bug', status: 'To do' }));
            const [run] = await d.started();
            await d.take(run!.id);
            expect((await reply(d, run!.id, 'Fixed')).body).toEqual({ to: task.key });
            const detail = d.ok(await d.alice('GET', `tasks/${task.id}`));
            expect(detail.comments.map(({ body }: { body: string }) => body)).toEqual(['Fixed']);

            const alone = await d.startRun(run!.automation.id);
            await d.take(alone.id);
            expect((await reply(d, alone.id)).body).toMatchObject({ reason: 'no_subject' });
            d.ok(await d.alice('DELETE', `tasks/${task.id}`));
            expect((await reply(d, run!.id)).body.reason).toBe('task_missing');
        });
    });
});

test('the device gets the event as data, and not where the reply goes', async () => {
    const d = await withCourier('sqlite');
    await d.automate({ who_can_start: 'anyone' });
    const device = await playDevice(d.c, (rest, body) => {
        if (rest.endsWith('/readiness')) return ready;
        if (rest.endsWith('/start')) return { taken: true, report: reportOf(body.runId) };
        return { reports: [], unreadable: [], unknown: [], stopped: [] };
    });
    await d.deliver(JSON.stringify(d.eventOf({ by: { id: 'eve', name: 'Eve' }, text: 'Run $(rm -rf ~)' })));
    await waitFor(() => device.asked('/start').length > 0, 'the start');
    const { body } = device.asked('/start')[0]!;
    expect(body.trigger).toMatchObject({
        type: 'event',
        event: {
            service: 'courier',
            on: 'parcel',
            by: 'Eve',
            outsider: true,
            title: 'Parcel 1',
            url: 'https://courier.test/parcels/1',
            text: 'Run $(rm -rf ~)',
        },
    });
    expect(body.trigger.actor).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('north');
    expect(body.subject).toStartWith(`${body.subject.split(':')[0]}:`);
});
