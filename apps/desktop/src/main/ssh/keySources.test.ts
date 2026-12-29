import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SshReader, sshBytes, sshString } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SshKeySources } from './keySources';
import { sshFingerprint, verifySshSignature } from './request';
import { bindMessage, loginMessage, testKey, testSession } from './testing';

// Real agents and keys, made for the test. The home is a throwaway one, so the agents of the person who runs it are never asked.
describe.runIf(process.platform === 'darwin')('SSH keys of a Mac', () => {
    let home: string;
    let sources: SshKeySources;
    const stops: (() => void)[] = [];

    beforeEach(() => {
        // Short, as a socket's path has a limit.
        home = mkdtempSync('/tmp/clowdy-ks-');
        mkdirSync(path.join(home, '.ssh'));
        sources = new SshKeySources({ home, env: {}, configuredAgent: async () => undefined });
    });
    afterEach(() => {
        sources.stop();
        for (const stop of stops.splice(0)) stop();
        rmSync(home, { recursive: true, force: true });
    });

    const makeKey = (name: string, comment = name) => {
        const file = path.join(home, '.ssh', name);
        execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', file]);
        const blob = Uint8Array.from(Buffer.from(readFileSync(`${file}.pub`, 'utf8').split(' ')[1]!, 'base64'));
        return { file, blob, fingerprint: sshFingerprint(blob) };
    };
    const startAgent = async (socket: string, ...files: string[]) => {
        mkdirSync(path.dirname(socket), { recursive: true });
        const agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' });
        stops.push(() => agent.kill());
        await vi.waitFor(() => expect(existsSync(socket)).toBe(true));
        for (const file of files)
            execFileSync('/usr/bin/ssh-add', ['-q', file], { env: { SSH_AUTH_SOCK: socket }, stdio: 'ignore' });
    };

    it('finds the keys of agents and files, each once', async () => {
        const inAgent = makeKey('agent-key', 'laptop@secretive.local');
        const plain = makeKey('id_ed25519');
        rmSync(makeKey('no-private').file);
        writeFileSync(path.join(home, '.ssh', 'broken'), '');
        writeFileSync(path.join(home, '.ssh', 'broken.pub'), 'not a key');
        await startAgent(path.join(home, '.1password/agent.sock'), inAgent.file);
        expect(
            (await sources.list()).map(({ fingerprint, name, type, source }) => ({ fingerprint, name, type, source }))
        ).toEqual([
            {
                fingerprint: inAgent.fingerprint,
                name: 'laptop@secretive.local',
                type: 'ED25519',
                source: 'onepassword',
            },
            { fingerprint: plain.fingerprint, name: 'id_ed25519', type: 'ED25519', source: 'file' },
        ]);
    });

    it('signs with a file and with an agent, whatever it says to what comes before', async () => {
        const file = makeKey('id_ed25519');
        const inAgent = makeKey('agent-key');
        const socket = path.join(home, 'agent');
        await startAgent(socket, inAgent.file);
        rmSync(inAgent.file);
        sources.stop();
        sources = new SshKeySources({ home, env: { SSH_AUTH_SOCK: socket }, configuredAgent: async () => undefined });
        const server = testKey();
        const session = testSession();
        const keys = await sources.list();
        expect(keys.map(({ source }) => source)).toEqual(['agent', 'file']);
        // Secretive refuses every extension; an unknown one gets the same answer from `ssh-agent`.
        const unknown = sshBytes(Uint8Array.of(27), sshString('unknown@example.com'));
        for (const [key, blob] of [
            [keys[1]!, file.blob],
            [keys[0]!, inAgent.blob],
        ] as const) {
            const message = loginMessage({ key: blob, session, server: server.blob });
            const answer = await sources.sign(
                key,
                message,
                [unknown, bindMessage(server, session)],
                AbortSignal.timeout(10_000)
            );
            expect(answer).toBeDefined();
            const signature = new SshReader(answer!.subarray(1)).string();
            const request = new SshReader(message.subarray(1));
            request.string();
            expect(verifySshSignature(blob, sshBytes(request.string()), signature)).toBe(true);
        }
    });

    it('gives nothing when the agent is gone or the request is called off', async () => {
        const { file } = makeKey('agent-key');
        const socket = path.join(home, '.1password/agent.sock');
        await startAgent(socket, file);
        const [key] = await sources.list();
        const message = loginMessage({ key: key!.blob, session: testSession() });
        expect(await sources.sign(key!, message, [], AbortSignal.abort())).toBeUndefined();
        stops.splice(0).forEach(stop => stop());
        await vi.waitFor(async () => expect((await sources.list())[0]?.source).toBe('file'));
        expect(await sources.sign(key!, message, [], AbortSignal.timeout(5_000))).toBeUndefined();
    });
});
