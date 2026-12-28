import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import {
    decodeSshAgentKeys,
    SSH_AGENT,
    SSH_RELAY_REST,
    SSH_RELAY_SUBPROTOCOL,
    SSH_RELAY_VERSION,
    SshAgentFrames,
    type SshRelayDeviceMessage,
    sshAgentFrame,
    sshRelayDeviceMessageSchema,
} from '@clowdy/protocol';

import { type ActorContext, actingFor, isOwnersWork, memberActor } from '../src/actor';
import { getProject } from '../src/db/projects';
import { createChat } from '../src/domain/chats';
import { WriteEnvironment } from '../src/git/writeEnv';
import { startServer } from '../src/http/server';
import { toolsFor } from '../src/runs/tools';
import { SshAgents } from '../src/ssh/agents';
import { describeSshCommand, sshCommandOf } from '../src/ssh/command';
import { cleanup, closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, toolDeps, waitFor } from './helpers';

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
