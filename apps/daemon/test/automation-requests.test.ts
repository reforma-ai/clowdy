import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { authorNote } from '../src/runs/prompts';
import { automationDevice, repository } from './automation-devices-fixture';
import { cleanup, closeFixtures, confirmFixtureClient, frames } from './backend-workspace-fixture';
import { cleanTempDirs, waitFor } from './helpers';
import { json } from './shared-device-fixture';

import type { StreamItem } from '@clowdy/protocol';
import type { AutomationDeviceFixture } from './automation-devices-fixture';
import type { Script } from './helpers';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const told = (d: AutomationDeviceFixture, words: string) =>
    waitFor(() => d.engine.prompts.find(prompt => prompt.includes(words)), `the agent to get "${words}"`);
const itemsOf = async (d: AutomationDeviceFixture, chatId: string) =>
    ((await (await d.open(d.bob.credential.token, `chats/${chatId}/items`)).json()) as StreamItem[]).map(
        ({ body }) => body
    );
/** Changes what Cloud tells the device of who asks, as a Cloud of another version would. */
function rewriteActor(d: AutomationDeviceFixture, change: (actor: Record<string, unknown>) => void) {
    const send = d.wires.send.bind(d.tunnel);
    d.wires.send = (peer, message) => {
        const { actor } = message as { actor?: Record<string, unknown> };
        if (actor) change(actor);
        return send(peer, message);
    };
}
/** Why it was refused. `expect().rejects` waits in a loop of its own, in which the device of this process loses its connection. */
const refusalOf = (work: Promise<unknown>): Promise<string> =>
    work.then(
        () => 'not refused',
        error => String(error)
    );
const secondSpace = (d: AutomationDeviceFixture) =>
    d.f.store.db.write(tx => d.f.store.createSpace(tx, d.f.client.principal, d.org.id, 'Second'));

describe('the IDs of requests', () => {
    test('a member is never answered with the result of Cloud, of another person or of another Space', async () => {
        const d = await automationDevice();
        await confirmFixtureClient(d.f, d.carol.credential.token);
        const first = await d.start({ startId: 'run-a' });
        const other = await secondSpace(d);
        const second = await d.start({ startId: 'run-b', spaceId: other.id });
        const [bob, carol] = [d.bob.credential.token, d.carol.credential.token];

        for (const requestId of ['run-a:create', 'run-a:send']) {
            const body = { type: 'chat.send', requestId, chatId: second.chatId, text: `From Bob ${requestId}` };
            const answer = await d.run(bob, body, other.id);
            expect(answer.status).toBe(200);
            const text = await answer.text();
            expect(text).toContain(second.chatId);
            expect(text).not.toContain(first.chatId);
        }
        await told(d, 'From Bob run-a:send');
        // Nor does what a member sends stand in the way of a start, or of another person with the same ID.
        for (const [token, text] of [
            [bob, 'Bob was first'],
            [carol, 'Carol was second'],
        ] as const)
            expect(
                (await d.run(token, { type: 'chat.send', requestId: 'next:send', chatId: first.chatId, text })).status
            ).toBe(200);
        await told(d, 'Carol was second');
        await d.start({ startId: 'next', prompt: 'The third start' });
        await told(d, 'The third start');
    });

    test('a kept result is given only to somebody who may still ask for it', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start({ startId: 'run-a' });
        const body = { type: 'chat.send', requestId: 'once-again', chatId, text: 'Once' };
        expect((await d.run(d.bob.credential.token, body)).status).toBe(200);
        expect((await d.run(d.bob.credential.token, body)).status).toBe(200);
        expect(d.engine.prompts.filter(prompt => prompt.includes('Once')).length).toBeLessThanOrEqual(1);
        // The chat is no longer one of the account's, which is how access to one chat ends.
        d.h.store.db.query('UPDATE chats SET owner_user_id=NULL, owner_backend_id=NULL WHERE id=?').run(chatId);
        expect((await d.run(d.bob.credential.token, body)).status).toBe(404);
        expect(await refusalOf(d.start({ startId: 'run-a' }))).toContain('not_found');
    });

    test('an ID of a start belongs to one Space', async () => {
        const d = await automationDevice();
        await repository(d);
        const other = await secondSpace(d);
        // At the same time too, while the first still waits for git.
        const [first, second] = await Promise.allSettled([
            d.start({ startId: 'run-a' }),
            d.start({ startId: 'run-b', spaceId: other.id }),
        ]);
        expect([first.status, second.status]).toEqual(['fulfilled', 'fulfilled']);
        expect(await refusalOf(d.start({ startId: 'run-a', spaceId: other.id }))).toContain('conflict');
        expect(await refusalOf(d.start({ startId: 'run-b' }))).toContain('conflict');
    });

    test('a start that failed goes on in its chat when it is repeated', async () => {
        const d = await automationDevice();
        const { agents } = d.h.daemon.services;
        const isEnabled = agents.isEnabled.bind(agents);
        const chats = () => d.h.store.db.query('SELECT id FROM chats').all() as { id: string }[];
        let isOn = true;
        agents.isEnabled = id => isOn && isEnabled(id);
        // The agent is turned off between the chat and its first message.
        const unsubscribe = d.h.store.subscribe(() => {
            if (chats().length > 0) isOn = false;
        });
        expect(await refusalOf(d.start({ startId: 'run-a' }))).toContain('unavailable');
        unsubscribe();
        const made = chats();
        expect(made).toHaveLength(1);

        isOn = true;
        const again = await d.start({ startId: 'run-a' });
        expect(again.chatId).toBe(made[0]!.id);
        expect(chats()).toHaveLength(1);
        await told(d, 'Do the work');
    });
});

describe('the person who writes', () => {
    test('is on the message, in the queue and on the answer, is told to the agent, and comes from Cloud only', async () => {
        const asking: Script = async function* (turn) {
            if (!turn.options.prompt.includes('Do the work')) return yield { type: 'done' };
            const answer = yield* turn.call('ask_user', {
                title: 'Which one?',
                questions: [{ id: 'which', prompt: 'Which one?', options: [{ id: 'b', label: 'Second' }] }],
            });
            yield { type: 'text', delta: `Heard ${JSON.stringify(answer)}`, done: true };
            yield { type: 'done' };
        };
        const d = await automationDevice(asking);
        const author = { userId: d.bob.user.id, name: 'Bob Member' };
        const { chatId, runId } = await d.start();
        const bob = d.bob.credential.token;
        const question = await waitFor(
            async () => (await itemsOf(d, chatId)).find(body => body.kind === 'question'),
            'the question'
        );

        for (const field of ['author', 'person', 'from']) {
            const forged = { type: 'chat.send', chatId, text: 'x', [field]: { userId: 'u', name: 'Ann' } };
            expect([400, 403]).toContain((await d.run(bob, forged)).status);
        }
        expect((await d.run(bob, { type: 'chat.send', chatId, text: 'While it waits' })).status).toBe(200);
        const snapshot = (await (await d.open(bob, `${d.P}/snapshot`)).json()) as {
            chats: { queue: { author: unknown }[] }[];
        };
        expect(snapshot.chats[0]!.queue).toMatchObject([{ text: 'While it waits', author }]);

        const answers = { which: { answer: 'Second' } };
        const answered = { type: 'run.answer', runId, questionId: question.questionId, answers };
        expect((await d.run(bob, answered)).status).toBe(200);
        expect(await told(d, 'While it waits')).toContain('[This message is from "Bob Member"]');
        const items = await waitFor(async () => {
            const found = await itemsOf(d, chatId);
            return found.some(body => body.kind === 'user' && body.text === 'While it waits') ? found : undefined;
        }, 'the message in the stream');
        expect(items.find(body => body.kind === 'user' && body.text === 'While it waits')).toMatchObject({ author });
        expect(items.find(body => body.kind === 'question')).toMatchObject({ answeredBy: author });
        expect(JSON.stringify(items.find(body => body.kind === 'assistant'))).toContain('This answer is from');
        // What Cloud itself sent is from nobody.
        expect(items.find(body => body.kind === 'user')).not.toHaveProperty('author');
    });

    test('has a name that reads as it looks', () => {
        expect(authorNote({ userId: 'u', name: 'Ann\u202Egnp\u200B\u2066 \u3164Lee"' }, 'message')).toBe(
            '[This message is from "Anngnp Lee\\""]'
        );
        expect(authorNote({ userId: 'u', name: '\u200B\u202E' }, 'answer')).toBe('[This answer is from "?"]');
    });

    test('has a picture for people of the Space, and never the digest of an email', async () => {
        const d = await automationDevice();
        const at = (spaceId: string, userId: string) => `/v1/spaces/${spaceId}/members/${userId}/profile`;
        const set = (avatar: unknown) =>
            d.f.store.db.write(tx =>
                tx.execute(
                    'INSERT INTO user_profiles ("userId", avatar) VALUES ($1,$2) ON CONFLICT ("userId") DO UPDATE SET avatar=excluded.avatar',
                    [d.bob.user.id, JSON.stringify(avatar)]
                )
            );
        const upload = { kind: 'upload', dataUrl: 'data:image/png;base64,AA==' };
        await set(upload);
        const seen = await d.f.call(d.carol.credential.token, at(d.space.id, d.bob.user.id));
        expect(await seen.json()).toEqual({ avatar: upload });
        await set({ kind: 'gravatar' });
        const gravatar = await d.f.call(d.carol.credential.token, at(d.space.id, d.bob.user.id));
        expect(await gravatar.json()).toEqual({ avatar: { kind: 'gaze' } });
        expect((await d.f.call(d.dan.credential.token, at(d.space.id, d.bob.user.id))).status).toBeGreaterThan(400);
        expect((await d.f.call(d.bob.credential.token, at(d.space.id, d.dan.user.id))).status).toBe(404);
        expect((await d.f.call(d.workerToken, at(d.space.id, d.bob.user.id))).status).toBe(403);
    });
});

describe('each layer of the way', () => {
    test('a client nobody approved, and a device of an older version, are refused', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const items = `chats/${chatId}/items`;
        const carol = await d.open(d.carol.credential.token, items);
        expect(carol.status).toBe(403);
        expect(await carol.text()).toContain('pairing code');

        d.wires.peers.get(d.machineId)!.data.workspaceRevision = 11;
        const old = await d.open(d.bob.credential.token, items);
        expect(old.status).toBe(409);
        expect(await old.text()).toContain('newer version');
        const device = await d.devices.readiness({ teamId: d.org.id, machineId: d.machineId });
        expect(device.readiness.checks).toContainEqual({
            id: 'online',
            answer: 'no',
            reason: 'old_version',
            fixedBy: 'owner',
        });
    });

    test('remote access that is off and an owner who is disabled end every decision at once', async () => {
        const d = await automationDevice();
        const actor = () => d.devices.actor(d.machineId, d.space.id);
        const set = (sql: string, ...values: (string | number | null)[]) =>
            d.f.store.db.write(tx => tx.execute(sql, values));
        expect(await actor()).toMatchObject({ kind: 'account' });
        await set('UPDATE machines SET "controllerRequired"=0 WHERE id=$1', d.machineId);
        await expect(actor()).rejects.toThrow('Remote access is disabled');
        await set('UPDATE machines SET "controllerRequired"=1 WHERE id=$1', d.machineId);
        await set('UPDATE users SET "disabledAt"=$1 WHERE id=$2', Date.now(), d.f.user.id);
        await expect(actor()).rejects.toThrow('Machine not found');
        const device = await d.devices.readiness({ teamId: d.org.id, machineId: d.machineId });
        expect(device.readiness.checks[0]).toMatchObject({ id: 'organization', reason: 'not_in_organization' });
    });

    test('no socket, no browser of a client, no token of a device and no other Space', async () => {
        const d = await automationDevice();
        await d.start();
        const bob = d.bob.credential.token;
        const upgrade = { headers: { upgrade: 'websocket', connection: 'Upgrade' } };
        expect((await d.open(bob, 'health')).status).toBe(200);
        expect((await d.open(bob, 'health', upgrade)).status).toBe(400);

        const stream = await d.open(bob, 'events');
        const reading = frames(stream.body!);
        cleanup.push(() => reading.cancel());
        const proxy = d.wires.requestProxy;
        const open = [...proxy.requests.keys()];
        expect(open).toHaveLength(1);
        expect(proxy.getLiveRequestAuthority(d.wires.peers.get(d.machineId)!, open[0]!)).toBeUndefined();

        // A device's own token is no person, whichever route it comes by.
        const ofWorker = { spaceId: d.space.id, token: d.workerToken };
        const health = new Request('http://cloud/v1/health');
        expect(await refusalOf(d.tunnel.request(ofWorker, d.machineId, health, 'health', '', () => {}))).toContain(
            'forbidden'
        );

        const other = await secondSpace(d);
        const input = { spaceId: other.id, spaceName: 'Second', folders: [], personal: false };
        await expect(d.tunnel.ensureSpace({ spaceId: d.space.id }, d.machineId, input)).rejects.toThrow('forbidden');
        await expect(d.tunnel.ensureSpace({ teamId: d.org.id }, d.machineId, input)).rejects.toThrow('forbidden');
    });

    test('Cloud refuses what is not for an automation chat before the device hears of it', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const bob = d.bob.credential.token;
        let sent = 0;
        rewriteActor(d, () => {
            sent++;
        });
        expect((await d.open(bob, 'agents')).status).toBe(403);
        expect((await d.run(bob, { type: 'chat.rename', chatId, title: 'Mine' })).status).toBe(403);
        // Without a Space the device can only be asked whether it is ready.
        const command = new Request('http://cloud/v1/commands', json({ requestId: 'no-space', type: 'chat.send' }));
        const ofNoSpace = d.tunnel.request({ teamId: d.org.id }, d.machineId, command, 'commands', '', () => {});
        expect(await refusalOf(ofNoSpace)).toContain('do not give access');
        expect(sent).toBe(0);
        expect((await d.open(bob, `chats/${chatId}/items`)).status).toBe(200);
        expect(sent).toBe(1);
    });

    test('what is no event of an automation chat is not in its stream', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const stream = await d.open(d.bob.credential.token, 'events');
        const reading = frames(stream.body!);
        cleanup.push(() => reading.cancel());
        d.h.ok('project.update', { projectId: d.projectId, settings: { worktreeSetup: 'TOKEN=secret ./setup' } });
        expect((await d.run(d.bob.credential.token, { type: 'chat.send', chatId, text: 'After it' })).status).toBe(200);
        await reading.until(frame => frame.includes('After it'));
        expect(reading.seen.join('\n')).not.toContain('secret');
    });

    test('the device answers nobody it cannot name, and no check of a device on the ordinary way', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const ask = async () => (await d.open(d.bob.credential.token, `chats/${chatId}/items`)).status;
        let change: (actor: Record<string, unknown>) => void = () => {};
        rewriteActor(d, actor => change(actor));
        expect(await ask()).toBe(200);
        change = actor => {
            actor.automations = 'somebody';
        };
        // It gives up the connection, as with every message it cannot read, and runs nothing.
        expect(await ask()).toBe(409);
        change = actor => {
            delete actor.person;
        };
        expect(await ask()).toBeGreaterThanOrEqual(400);

        // Cloud refuses it first, in its own words, and the device does by itself when Cloud does not.
        const direct = await d.f.remote(d.f.client.token, 'automations/readiness', 'POST', json({}));
        expect(direct.status).toBe(403);
        expect(await direct.text()).not.toContain('Only Cloud');
        change = actor => {
            delete actor.automations;
        };
        const check = new Request('http://cloud/v1/automations/readiness', json({}));
        const byDevice = await d.tunnel.request(
            { teamId: d.org.id },
            d.machineId,
            check,
            'automations/readiness',
            '',
            () => {}
        );
        expect(byDevice.status).toBe(403);
        expect(await byDevice.text()).toContain('Only Cloud');
        const device = await d.devices.readiness({ teamId: d.org.id, machineId: d.machineId });
        expect(device.readiness.checks.find(({ id }) => id === 'online')).toMatchObject({ reason: 'no_answer' });
    });

    test('a person whose role changed opens the stream again', async () => {
        const d = await automationDevice();
        await d.start();
        const stream = await d.open(d.bob.credential.token, 'events');
        const reading = frames(stream.body!);
        cleanup.push(() => reading.cancel());
        expect(await reading.closedWithin(700)).toBe(false);
        await d.f.store.db.write(tx =>
            tx.execute('UPDATE memberships SET role=\'admin\' WHERE "userId"=$1', [d.bob.user.id])
        );
        expect(await reading.closedWithin(2000)).toBe(true);
        expect((await d.open(d.bob.credential.token, 'events')).status).toBe(200);
    });

    test('streams of one person share a check, and a check holds up no write', async () => {
        const d = await automationDevice();
        await d.start();
        const streams = await Promise.all([1, 2, 3].map(() => d.open(d.bob.credential.token, 'events')));
        for (const { body } of streams) {
            const reading = frames(body!);
            cleanup.push(() => reading.cancel());
        }
        clearInterval(d.wires.timer);
        await d.tunnel.sweep();
        const { db } = d.f.store;
        const [read, write] = [db.read.bind(db), db.write.bind(db)];
        const count = { read: 0, write: 0 };
        db.read = work => {
            count.read++;
            return read(work);
        };
        db.write = work => {
            count.write++;
            return write(work);
        };
        await d.wires.requestProxy.sweep(Date.now());
        Object.assign(db, { read, write });
        expect(count).toEqual({ read: 1, write: 0 });
    });
});
