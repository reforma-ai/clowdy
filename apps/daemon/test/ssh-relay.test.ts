import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import {
    decodeSshAgentKeys,
    encodeSshAgentKeys,
    SSH_AGENT,
    SSH_RELAY_REST,
    SSH_RELAY_SUBPROTOCOL,
    SSH_RELAY_VERSION,
    SSH_SESSION_BIND,
    SshAgentFrames,
    type SshRelayDesktopMessage,
    type SshRelayDeviceMessage,
    sshAgentFrame,
    sshBytes,
    sshRelayDeviceMessageSchema,
    sshString,
    sshUint32,
} from '@clowdy/protocol';

import { type ActorContext, actingFor, isOwnersWork, memberActor } from '../src/actor';
import { getProject } from '../src/db/projects';
import { createChat } from '../src/domain/chats';
import { WriteEnvironment } from '../src/git/writeEnv';
import { startServer } from '../src/http/server';
import { toolsFor } from '../src/runs/tools';
import { SshAgents, type SshAgentsOptions, type SshWake } from '../src/ssh/agents';
import { describeSshCommand, sshCommandOf } from '../src/ssh/command';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, toolDeps, waitFor } from './helpers';

import type { PushMessage } from '../src/backend/push/provider';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

async function run(args: string[], env: Record<string, string> = {}, cwd?: string) {
    const child = Bun.spawn(args, { cwd, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return { out, err, code };
}

/** A throwaway agent with one new key. */
async function agentWithKey(name: string) {
    const dir = tempDir();
    const key = join(dir, 'key');
    // A socket's path is short on macOS, which its temporary folder leaves little of.
    const socket = `/tmp/clowdy-${name}-${crypto.randomUUID().slice(0, 8)}.sock`;
    const agent = Bun.spawn(['ssh-agent', '-D', '-a', socket], { stdout: 'ignore', stderr: 'ignore' });
    cleanup.push(() => agent.kill());
    expect((await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key])).code).toBe(0);
    for (let i = 0; (await run(['ssh-add', '-q', key], { SSH_AUTH_SOCK: socket })).code !== 0; i++) {
        if (i > 50) throw new Error('The agent did not start');
        await Bun.sleep(20);
    }
    return { socket, publicKey: `${key}.pub` };
}

function ask(socket: string, message: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const frames = new SshAgentFrames();
        const client = createConnection(socket, () => client.write(sshAgentFrame(message)));
        client.on('error', reject);
        client.on('data', data => {
            const [reply] = frames.push(data);
            if (!reply) return;
            client.destroy();
            resolve(reply);
        });
    });
}

/** Opens the channel as a desktop that approves everything and signs with `agent`. */
async function desktop(url: string, machineId: string, token: string, agent: string) {
    const seen: SshRelayDeviceMessage[] = [];
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/v1/machines/${machineId}/daemon/v1/${SSH_RELAY_REST}`, {
        protocols: [SSH_RELAY_SUBPROTOCOL],
        headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
    } as unknown as string[]);
    cleanup.push(() => ws.close());
    ws.onmessage = async event => {
        const message = sshRelayDeviceMessageSchema.parse(JSON.parse(String(event.data)));
        seen.push(message);
        if (message.type !== 'message') return;
        const reply = await ask(agent, Uint8Array.from(Buffer.from(message.data, 'base64')));
        ws.send(
            JSON.stringify({
                type: 'reply',
                connection: message.connection,
                seq: message.seq,
                data: Buffer.from(reply).toString('base64'),
            })
        );
    };
    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
    });
    ws.send(JSON.stringify({ type: 'hello', version: SSH_RELAY_VERSION }));
    return { ws, seen };
}

describe('SSH keys of a desktop on a device', () => {
    test('a terminal lists and signs with the key of the desktop over the relay, and has none once it is gone', async () => {
        const mac = await agentWithKey('mac');
        const f = await fixture({
            enableSshAgentRelay: true,
            enableHostedBrowserTargets: false,
            // No agent of the person who runs the tests.
            gitEnvironment: new WriteEnvironment({ env: () => ({ SHELL: '/usr/bin/false' }) }),
        });
        const { ws, seen } = await desktop(f.url, f.machine.id, f.client.token, mac.socket);
        const { services } = f.h.daemon;
        const project = getProject(services.store.db, f.h.openRepo().id)!;
        const terminal = services.terminals.create(project, {
            projectId: project.id,
            folderId: project.folders[0]!.id,
            cols: 80,
            rows: 24,
        });
        const env = services.terminals.require(terminal.id).spec.env;
        const socket = env.SSH_AUTH_SOCK!;
        expect(socket).toEndWith('.sock');

        await waitFor(
            async () => (await run(['ssh-add', '-L'], { SSH_AUTH_SOCK: socket })).out.includes('mac'),
            'keys'
        );

        const dir = tempDir();
        writeFileSync(join(dir, 'text'), 'hello');
        const signed = await run(['ssh-keygen', '-Y', 'sign', '-n', 'git', '-f', mac.publicKey, join(dir, 'text')], {
            SSH_AUTH_SOCK: socket,
        });
        expect(signed).toMatchObject({ code: 0 });
        expect(await Bun.file(join(dir, 'text.sig')).text()).toContain('BEGIN SSH SIGNATURE');
        expect(seen.find(message => message.type === 'open')).toMatchObject({
            origin: { kind: 'terminal', id: terminal.id },
        });

        ws.close();
        await waitFor(async () => (await run(['ssh-add', '-L'], { SSH_AUTH_SOCK: socket })).code === 1, 'no keys');
    }, 20_000);

    test('a phone that is away is woken by a push and signs once it is back', async () => {
        const mobile = await agentWithKey('mobile');
        const pushes: PushMessage[] = [];
        const f = await fixture(
            {
                enableSshAgentRelay: true,
                enableHostedBrowserTargets: false,
                gitEnvironment: new WriteEnvironment({ env: () => ({ SHELL: '/usr/bin/false' }) }),
            },
            {
                push: {
                    android: {
                        send: async (_target, message) => {
                            pushes.push(message);
                            return 'sent';
                        },
                    },
                },
            }
        );
        // The phone wants to hear of no chat.
        const registered = await f.call(f.client.token, '/v1/session/push', 'PUT', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                platform: 'android',
                appId: 'app.clowdy.mobile',
                token: 'fcm-token:of-the-phone_1',
                locale: 'en',
                scope: 'none',
                replies: false,
                completionSound: false,
                attentionSound: false,
            }),
        });
        expect(await registered.json()).toEqual({ active: true });
        const [blob, comment] = [readFileSync(mobile.publicKey, 'utf8').split(' ')[1]!, 'mobile'];
        const phone = await desktop(f.url, f.machine.id, f.client.token, mobile.socket);
        phone.ws.send(
            JSON.stringify({ type: 'advertise', clientId: 'phone', keys: [{ blob, comment }], wakeable: true })
        );
        const { services } = f.h.daemon;
        const file = join(services.config.dataDir, 'ssh-advertised-keys.json');
        await waitFor(() => existsSync(file), 'the advertised key');
        phone.ws.close();
        await Bun.sleep(200);

        const project = getProject(services.store.db, f.h.openRepo().id)!;
        const terminal = services.terminals.create(project, {
            projectId: project.id,
            folderId: project.folders[0]!.id,
            cols: 80,
            rows: 24,
        });
        const text = join(tempDir(), 'text');
        writeFileSync(text, 'hello');
        const signed = run(['ssh-keygen', '-Y', 'sign', '-n', 'git', '-f', mobile.publicKey, text], {
            SSH_AUTH_SOCK: services.terminals.require(terminal.id).spec.env.SSH_AUTH_SOCK!,
        });
        await waitFor(() => pushes.length > 0, 'the wake push');
        expect(pushes).toMatchObject([{ kind: 'ssh-approval', body: 'Approve SSH key request', ttlSeconds: 90 }]);
        const back = await desktop(f.url, f.machine.id, f.client.token, mobile.socket);
        back.ws.send(JSON.stringify({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' }));
        expect(await signed).toMatchObject({ code: 0 });
        expect(pushes).toHaveLength(1);
    }, 20_000);

    test('is not offered by a device that has no stand-in agents, nor to a member', async () => {
        const f = await fixture({ enableHostedBrowserTargets: false });
        const refused = await fetch(`${f.url}/v1/machines/${f.machine.id}/daemon/v1/${SSH_RELAY_REST}`, {
            headers: {
                authorization: `Bearer ${f.client.token}`,
                'x-clowdy-backend-protocol': '1',
                connection: 'upgrade',
                upgrade: 'websocket',
                'sec-websocket-version': '13',
                'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
                'sec-websocket-protocol': SSH_RELAY_SUBPROTOCOL,
            },
        });
        expect(refused.status).toBe(400);
    }, 20_000);
});

describe("the daemon's git writes", () => {
    test('reach the desktop for the owner and not for a member', async () => {
        const shell = process.env.SHELL;
        // No agent of the person who runs the tests.
        process.env.SHELL = '/usr/bin/false';
        cleanup.push(() => void (process.env.SHELL = shell));
        const f = await fixture({ enableSshAgentRelay: true, enableHostedBrowserTargets: false });
        const { services } = f.h.daemon;
        const server = startServer({ services, version: '0.0.0-test', startedAt: Date.now(), shutdown() {} });
        cleanup.push(() => void server.stop(true));
        const project = getProject(services.store.db, f.h.openRepo().id)!;
        const { id: folderId, path } = project.folders[0]!;
        const seen = join(tempDir(), 'socket');
        const hook = join(path, '.git/hooks/pre-commit');
        mkdirSync(join(path, '.git/hooks'), { recursive: true });
        writeFileSync(hook, `#!/bin/sh\nprintf '%s' "$SSH_AUTH_SOCK" > '${seen}'\n`, { mode: 0o755 });

        const socketOf = async (actor?: ActorContext) => {
            const file = `${crypto.randomUUID()}.txt`;
            writeFileSync(join(path, file), 'text');
            const response = await server.dispatch(
                new Request(`http://device/v1/projects/${project.id}/git/commit`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ folderId, paths: [file], message: 'test' }),
                }),
                actor
            );
            expect({ status: response.status, body: await response.text() }).toMatchObject({ status: 200 });
            return Bun.file(seen).text();
        };
        const ours = services.config.dataDir;
        expect(await socketOf()).toStartWith(join(ours, 'ssh'));
        expect(await socketOf(memberActor('backend', 'member', new Set([project.id])))).not.toContain(ours);
    }, 20_000);

    test("of a chat's tools are for whose chat it is", async () => {
        const f = await fixture({ enableHostedBrowserTargets: false });
        const { services } = f.h.daemon;
        const { store } = services;
        const project = getProject(store.db, f.h.openRepo().id)!;
        const { path } = project.folders[0]!;
        expect((await run(['git', 'remote', 'add', 'origin', 'https://git.invalid/a/b.git'], {}, path)).code).toBe(0);
        const seen: boolean[] = [];
        const gitRemote = {
            push: async () => {
                await Bun.sleep(1);
                seen.push(isOwnersWork());
                throw new Error('Not pushed');
            },
        };
        for (const owner of [undefined, { backendId: 'backend', userId: 'member' }]) {
            const chat = createChat(store, { projectId: project.id, title: 'Chat', ...(owner && { owner }) });
            const work = services.runs.createRun({ project, role: 'orchestrator', chatId: chat.id, summary: 'Work' });
            const tool = toolsFor({ ...toolDeps(services), gitRemote }, work, 'default').find(
                ({ name }) => name === 'git_post_commit'
            )!;
            // The agent's call comes over the daemon's own door, which is the owner's.
            await actingFor(true, () => tool.execute({ cwd: path }, new AbortController().signal));
        }
        expect(seen).toEqual([true, false]);
    }, 20_000);
});

test("a Space the owner opens on the device is cloned as the owner's work", async () => {
    const seen: boolean[] = [];
    class Recorded extends WriteEnvironment {
        override async of(): Promise<Record<string, string>> {
            seen.push(isOwnersWork());
            throw new Error('Not cloned');
        }
    }
    const f = await fixture({ enableHostedBrowserTargets: false, gitEnvironment: new Recorded() });
    await f.store.db.write(tx =>
        tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', [
            'fld_private',
            f.space.id,
            'private',
            'git@git.invalid:a/b.git',
            Date.now(),
        ])
    );
    await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST');
    expect(new Set(seen)).toEqual(new Set([true]));
}, 20_000);

describe('stand-in agents', () => {
    function agents(local?: string) {
        const made = new SshAgents({
            directory: join('/tmp', `clowdy-ssh-${crypto.randomUUID().slice(0, 8)}`),
            local: () => local,
        });
        cleanup.push(() => made.stop());
        return made;
    }

    test('put the keys of the device before those of the desktop and sign with the agent that has the key', async () => {
        const [own, lent] = await Promise.all([agentWithKey('own'), agentWithKey('lent')]);
        const made = agents(own.socket);
        const sent: number[] = [];
        const handlers = made.bind({
            signal: new AbortController().signal,
            close: () => undefined,
            send: message => {
                if (message.type !== 'message') return;
                const data = Uint8Array.from(Buffer.from(message.data, 'base64'));
                sent.push(data[0]!);
                void ask(lent.socket, data).then(reply =>
                    handlers.onMessage({
                        type: 'reply',
                        connection: message.connection,
                        seq: message.seq,
                        data: Buffer.from(reply).toString('base64'),
                    })
                );
            },
        })!;
        const socket = made.socketFor({ kind: 'chat', id: 'cht_1' })!;
        const listed = decodeSshAgentKeys(await ask(socket, Uint8Array.of(SSH_AGENT.requestIdentities)));
        expect(listed.map(key => key.comment)).toEqual(['own', 'lent']);

        const sign = async (publicKey: string) => {
            const file = join(tempDir(), 'text');
            writeFileSync(file, 'hello');
            return (
                await run(['ssh-keygen', '-Y', 'sign', '-n', 'file', '-f', publicKey, file], { SSH_AUTH_SOCK: socket })
            ).code;
        };
        sent.length = 0;
        expect(await sign(own.publicKey)).toBe(0);
        expect(sent).not.toContain(SSH_AGENT.signRequest);
        expect(await sign(lent.publicKey)).toBe(0);
        expect(sent).toContain(SSH_AGENT.signRequest);
    });

    test('are an agent with no keys when there is nobody to ask, and refuse to take one', async () => {
        const socket = agents().socketFor({ kind: 'git' })!;
        expect(decodeSshAgentKeys(await ask(socket, Uint8Array.of(SSH_AGENT.requestIdentities)))).toEqual([]);
        expect((await ask(socket, Uint8Array.of(17, 0)))[0]).toBe(SSH_AGENT.failure);
    });

    test('do not open a client on the desktop that is gone by then', async () => {
        const sent: string[] = [];
        let found = () => {};
        const made = new SshAgents({
            directory: join('/tmp', `clowdy-ssh-${crypto.randomUUID().slice(0, 8)}`),
            commandOf: () => new Promise(resolve => (found = () => resolve(undefined))),
        });
        cleanup.push(() => made.stop());
        made.bind({
            signal: new AbortController().signal,
            close: () => undefined,
            send: message => void sent.push(message.type),
        });
        const client = createConnection(made.socketFor({ kind: 'git' })!, () =>
            client.write(sshAgentFrame(Uint8Array.of(SSH_AGENT.requestIdentities)))
        );
        const looked = found;
        await waitFor(() => found !== looked, 'the search for its command');
        client.destroy();
        await waitFor(() => sent.length > 0, 'the end of the client');
        found();
        await Bun.sleep(20);
        expect(sent).toEqual(['close']);
    });

    test('keep the path of a chat and give each its own', () => {
        const made = agents();
        const first = made.socketFor({ kind: 'chat', id: 'cht_1' });
        expect(made.socketFor({ kind: 'chat', id: 'cht_1' })).toBe(first);
        expect(made.socketFor({ kind: 'chat', id: 'cht_2' })).not.toBe(first);
    });
});

describe('signers of a stand-in agent', () => {
    const IDENTITIES = Uint8Array.of(SSH_AGENT.requestIdentities);
    const blobOf = (name: string) => sshBytes(sshString('ssh-test'), sshString(name));
    const advertised = (name: string) => ({ blob: Buffer.from(blobOf(name)).toString('base64'), comment: name });
    const signRequest = (name: string) =>
        sshBytes(SSH_AGENT.signRequest, sshString(blobOf(name)), sshString('data'), sshUint32(0));
    const binding = (session: string, forwarded = 0) =>
        sshBytes(
            SSH_AGENT.extension,
            sshString(SSH_SESSION_BIND),
            sshString('host'),
            sshString(session),
            sshString('signature'),
            forwarded
        );
    const signedBy = (reply: Uint8Array) =>
        reply[0] === SSH_AGENT.signResponse ? Buffer.from(reply.subarray(5)).toString() : undefined;

    function setUp(options: Partial<SshAgentsOptions> = {}) {
        const wakes: SshWake[] = [];
        const made = new SshAgents({
            directory: join('/tmp', `clowdy-ssh-${crypto.randomUUID().slice(0, 8)}`),
            commandOf: async () => ({ command: 'ssh deploy@prod', host: 'prod' }),
            onWake: wake => void wakes.push(wake),
            ...options,
        });
        cleanup.push(() => made.stop());
        return { made, wakes, socket: made.socketFor({ kind: 'chat', id: 'cht_1' })! };
    }

    /** A client that signs with its own name. `silent`: it is connected and answers nothing. */
    function signer(made: SshAgents, name: string, keys: string[], { silent = false } = {}) {
        const seen: Uint8Array[] = [];
        const opened: SshRelayDeviceMessage[] = [];
        const abort = new AbortController();
        const handlers = made.bind({
            signal: abort.signal,
            close: () => gone(),
            send: message => {
                if (message.type === 'open') opened.push(message);
                if (message.type !== 'message') return;
                const data = Uint8Array.from(Buffer.from(message.data, 'base64'));
                seen.push(data);
                if (silent) return;
                const reply =
                    data[0] === SSH_AGENT.requestIdentities
                        ? encodeSshAgentKeys(keys.map(key => ({ blob: blobOf(key), comment: key })))
                        : data[0] === SSH_AGENT.signRequest
                          ? sshBytes(SSH_AGENT.signResponse, sshString(name))
                          : Uint8Array.of(SSH_AGENT.success);
                queueMicrotask(() =>
                    handlers.onMessage({
                        type: 'reply',
                        connection: message.connection,
                        seq: message.seq,
                        data: Buffer.from(reply).toString('base64'),
                    })
                );
            },
        })!;
        const gone = () => {
            if (abort.signal.aborted) return;
            abort.abort();
            handlers.onClose();
        };
        const tell = (message: SshRelayDesktopMessage) => handlers.onMessage(message);
        const isGone = () => abort.signal.aborted;
        return {
            seen,
            opened,
            gone,
            isGone,
            tell,
            signs: () => seen.filter(data => data[0] === SSH_AGENT.signRequest).length,
        };
    }

    /** A phone that advertised its key and went to sleep. */
    function asleep(made: SshAgents, clientId: string, keys: string[]) {
        const phone = signer(made, clientId, keys);
        phone.tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId });
        phone.tell({ type: 'advertise', clientId, keys: keys.map(advertised), wakeable: true });
        phone.gone();
    }

    const list = async (socket: string) => decodeSshAgentKeys(await ask(socket, IDENTITIES)).map(key => key.comment);

    test('list the keys of all, the last active first and those that are away at the end', async () => {
        const { made, socket } = setUp();
        asleep(made, 'away', ['away', 'shared']);
        const first = signer(made, 'first', ['a', 'shared']);
        signer(made, 'second', ['b']);
        expect(await list(socket)).toEqual(['b', 'a', 'shared', 'away']);
        first.tell({ type: 'active' });
        expect(await list(socket)).toEqual(['a', 'shared', 'b', 'away']);
    });

    test('are asked for the key they have, the last active one when several do', async () => {
        const { made, socket, wakes } = setUp();
        const first = signer(made, 'first', ['a', 'shared']);
        const second = signer(made, 'second', ['b', 'shared']);
        // Nobody has listed yet.
        expect(signedBy(await ask(socket, signRequest('a')))).toBe('first');
        expect(signedBy(await ask(socket, signRequest('b')))).toBe('second');
        expect(signedBy(await ask(socket, signRequest('shared')))).toBe('second');
        first.tell({ type: 'active' });
        expect(signedBy(await ask(socket, signRequest('shared')))).toBe('first');
        expect([first.signs(), second.signs()]).toEqual([2, 2]);
        expect((await ask(socket, signRequest('unknown')))[0]).toBe(SSH_AGENT.failure);
        expect(wakes).toEqual([]);
    });

    test('are woken for a key, told of the servers in order and then asked to sign', async () => {
        const { made, socket, wakes } = setUp();
        asleep(made, 'phone', ['mobile']);
        const messages = [binding('one'), binding('two', 1), signRequest('mobile')];
        const replies: Uint8Array[] = [];
        const frames = new SshAgentFrames();
        const client = createConnection(socket, () => {
            for (const message of messages) client.write(sshAgentFrame(message));
        });
        cleanup.push(() => client.destroy());
        client.on('data', data => replies.push(...frames.push(data)));
        await waitFor(() => wakes.length === 1, 'the wake');
        expect(wakes).toEqual([
            { clientId: 'phone', origin: { kind: 'chat', id: 'cht_1' }, command: 'ssh deploy@prod', host: 'prod' },
        ]);
        const phone = signer(made, 'phone', ['mobile']);
        expect(phone.seen).toEqual([]);
        phone.tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' });
        await waitFor(() => replies.length === 3, 'the signature');
        expect(signedBy(replies[2]!)).toBe('phone');
        expect(phone.opened).toHaveLength(1);
        expect(phone.seen).toEqual(messages);
    });

    test('are woken once for requests close together, and again after they came and went', async () => {
        const { made, socket, wakes } = setUp({ wakeIntervalMs: 300 });
        asleep(made, 'phone', ['mobile']);
        const both = [ask(socket, signRequest('mobile')), ask(socket, signRequest('mobile'))];
        await waitFor(() => wakes.length === 1, 'the wake');
        const phone = signer(made, 'phone', ['mobile']);
        phone.tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' });
        expect((await Promise.all(both)).map(signedBy)).toEqual(['phone', 'phone']);
        expect(wakes).toHaveLength(1);
        phone.gone();
        const later = ask(socket, signRequest('mobile'));
        await waitFor(() => wakes.length === 2, 'the second wake');
        signer(made, 'phone', ['mobile']).tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' });
        expect(signedBy(await later)).toBe('phone');
    });

    test('that went away before they answered are woken, and another with the key may come instead', async () => {
        const { made, socket, wakes } = setUp();
        const stuck = signer(made, 'phone', ['mobile'], { silent: true });
        stuck.tell({ type: 'advertise', clientId: 'phone', keys: [advertised('mobile')], wakeable: true });
        const reply = ask(socket, signRequest('mobile'));
        await waitFor(() => stuck.signs() === 1, 'the request');
        expect(wakes).toEqual([]);
        stuck.gone();
        await waitFor(() => wakes.length === 1, 'the wake');
        signer(made, 'tablet', ['mobile']).tell({
            type: 'advertise',
            clientId: 'tablet',
            keys: [advertised('mobile')],
        });
        expect(signedBy(await reply)).toBe('tablet');
    });

    test('are not waited for once the program is gone', async () => {
        const { made, socket, wakes } = setUp();
        asleep(made, 'phone', ['mobile']);
        const client = createConnection(socket, () => client.write(sshAgentFrame(signRequest('mobile'))));
        await waitFor(() => wakes.length === 1, 'the wake');
        client.destroy();
        await Bun.sleep(50);
        const phone = signer(made, 'phone', ['mobile']);
        phone.tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' });
        await Bun.sleep(50);
        expect(phone.seen).toEqual([]);
    });

    test('that can be woken are remembered over a restart until they advertise nothing', async () => {
        const advertisedFile = join(tempDir(), 'keys.json');
        const before = setUp({ advertisedFile }).made;
        asleep(before, 'phone', ['mobile']);
        const mac = signer(before, 'mac', ['mac']);
        mac.tell({ type: 'advertise', clientId: 'mac', keys: [advertised('mac')] });
        before.stop();
        expect(statSync(advertisedFile).mode & 0o777).toBe(0o600);

        const { made, socket } = setUp({ advertisedFile });
        expect(await list(socket)).toEqual(['mobile']);
        const phone = signer(made, 'phone', []);
        phone.tell({ type: 'advertise', clientId: 'phone', keys: [], wakeable: true });
        phone.gone();
        expect(await list(socket)).toEqual([]);
        expect(JSON.parse(readFileSync(advertisedFile, 'utf8'))).toEqual({ clients: [] });
    });

    test('are forgotten when they were not seen for too long', async () => {
        const advertisedFile = join(tempDir(), 'keys.json');
        const saved = () => JSON.parse(readFileSync(advertisedFile, 'utf8')).clients;
        const day = 24 * 60 * 60_000;
        const entry = (clientId: string, age: number) => ({
            clientId,
            lastSeenAt: Date.now() - age,
            keys: [advertised(clientId)],
        });
        writeFileSync(advertisedFile, JSON.stringify({ clients: [entry('old', 15 * day), entry('recent', 13 * day)] }));
        const loaded = setUp({ advertisedFile });
        expect(saved()).toMatchObject([{ clientId: 'recent' }]);
        expect(await list(loaded.socket)).toEqual(['recent']);
        const startedAt = Date.now();
        const back = signer(loaded.made, 'recent', ['recent']);
        back.tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'recent' });
        expect(saved()[0].lastSeenAt).toBeGreaterThanOrEqual(startedAt);

        const { made, socket, wakes } = setUp({ advertisedFile: join(tempDir(), 'keys.json'), advertisedTtlMs: 200 });
        const phone = signer(made, 'phone', ['mobile']);
        phone.tell({ type: 'advertise', clientId: 'phone', keys: [advertised('mobile')], wakeable: true });
        // Its time runs from when it went away.
        await Bun.sleep(250);
        phone.gone();
        expect(await list(socket)).toEqual(['mobile']);
        await Bun.sleep(250);
        expect((await ask(socket, signRequest('mobile')))[0]).toBe(SSH_AGENT.failure);
        expect(await list(socket)).toEqual([]);
        expect(wakes).toEqual([]);
    });

    test('are forgotten after three wakes in a row that nobody answered', async () => {
        const { made, socket, wakes } = setUp({ wakeIntervalMs: 0, signTimeoutMs: 100 });
        asleep(made, 'phone', ['mobile']);
        const miss = async () => expect((await ask(socket, signRequest('mobile')))[0]).toBe(SSH_AGENT.failure);
        await miss();
        await miss();
        // It comes back, and the count starts again.
        const phone = signer(made, 'phone', ['mobile']);
        phone.tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' });
        phone.gone();
        await miss();
        await miss();
        expect(await list(socket)).toEqual(['mobile']);
        await miss();
        expect(wakes).toHaveLength(5);
        expect(await list(socket)).toEqual([]);
        await miss();
        expect(wakes).toHaveLength(5);
    });

    test('count one missed wake for all programs that waited for it', async () => {
        const { made, socket, wakes } = setUp({ signTimeoutMs: 100 });
        asleep(made, 'phone', ['mobile']);
        await Promise.all([1, 2, 3, 4].map(() => ask(socket, signRequest('mobile'))));
        expect(wakes).toHaveLength(1);
        expect(await list(socket)).toEqual(['mobile']);
    });

    test.each([
        ['list', IDENTITIES],
        ['binding', binding('one')],
    ])('asleep behind an open socket are let go after an unanswered %s and woken to sign', async (_, first) => {
        const { made, socket, wakes } = setUp({ listTimeoutMs: 100 });
        const stuck = signer(made, 'phone', ['mobile'], { silent: true });
        stuck.tell({ type: 'advertise', clientId: 'phone', keys: [advertised('mobile')], wakeable: true });
        await ask(socket, first);
        const reply = ask(socket, signRequest('mobile'));
        await waitFor(() => wakes.length === 1, 'the wake');
        expect(stuck.signs()).toBe(0);
        signer(made, 'phone', ['mobile']).tell({ type: 'hello', version: SSH_RELAY_VERSION, clientId: 'phone' });
        expect(signedBy(await reply)).toBe('phone');
    });

    test('keep their socket while a person decides, or when they never said who they are', async () => {
        const { made, socket, wakes } = setUp({ listTimeoutMs: 100, signTimeoutMs: 300 });
        const phone = signer(made, 'phone', ['mobile'], { silent: true });
        phone.tell({ type: 'advertise', clientId: 'phone', keys: [advertised('mobile')], wakeable: true });
        expect((await ask(socket, signRequest('mobile')))[0]).toBe(SSH_AGENT.failure);
        expect(phone.isGone()).toBe(false);
        const old = signer(made, 'old', ['old'], { silent: true });
        await list(socket);
        expect([phone.isGone(), old.isGone()]).toEqual([true, false]);
        expect(wakes).toEqual([]);
    });

    test('are kept for 16 clients, and a broken file is no keys', async () => {
        const advertisedFile = join(tempDir(), 'keys.json');
        writeFileSync(advertisedFile, '{"clients":[{}]}');
        const { made, socket } = setUp({ advertisedFile });
        expect(await list(socket)).toEqual([]);
        for (let i = 0; i < 17; i++) asleep(made, `phone-${i}`, [`key-${i}`]);
        const keys = await list(socket);
        expect(keys).toHaveLength(16);
        expect(keys[0]).toBe('key-16');
        expect(keys).not.toContain('key-0');
        expect(existsSync(advertisedFile)).toBe(true);
    });
});

describe('the command that asks', () => {
    test.each([
        [['ssh', 'deploy@prod', 'uptime'], 'prod'],
        [['ssh', '-p', '2222', '-o', 'BatchMode=yes', '-v', 'prod.example.com'], 'prod.example.com'],
        [['ssh', '-vp2222', 'prod'], 'prod'],
        [['ssh', '-vp', '2222', 'prod'], 'prod'],
        [['ssh', '-l', 'deploy', '--', 'prod'], 'prod'],
        [['ssh', 'ssh://deploy@prod:2222/'], 'prod'],
        [['ssh', 'git@github.com', "git-upload-pack 'a/b'"], 'github.com'],
        [['ssh', 'deploy@fe80::1%en0'], 'fe80::1%en0'],
        [['ssh', '-V'], undefined],
    ])('%j names %s', (args, host) => {
        expect(describeSshCommand(args).host).toBe(host);
    });

    test('is told only when one ssh has the socket', async () => {
        const proc = tempDir();
        const add = (pid: number, comm: string, socket: string) => {
            mkdirSync(join(proc, String(pid)));
            writeFileSync(join(proc, String(pid), 'comm'), `${comm}\n`);
            writeFileSync(join(proc, String(pid), 'environ'), `A=1\0SSH_AUTH_SOCK=${socket}\0`);
            writeFileSync(join(proc, String(pid), 'cmdline'), 'ssh\0deploy@prod\0');
        };
        add(1, 'bash', '/a');
        add(2, 'ssh', '/a');
        add(3, 'ssh', '/b');
        expect(await sshCommandOf('/a', proc)).toEqual({ command: 'ssh deploy@prod', host: 'prod' });
        add(4, 'ssh', '/a');
        expect(await sshCommandOf('/a', proc)).toBeUndefined();
        expect(await sshCommandOf('/a', join(proc, 'none'))).toBeUndefined();
    });
});
