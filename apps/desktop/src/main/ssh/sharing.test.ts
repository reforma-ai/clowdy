import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
    decodeSshAgentKeys,
    encodeOpenSshPublicKey,
    SSH_AGENT,
    SSH_APPROVAL_TIMEOUT_MS,
    type SshRelayDesktopMessage,
    type SshRelayOrigin,
} from '@clowdy/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BrowserRouteError } from '../backends/service';
import { sshFingerprint } from './request';
import { SshKeySharing, type SshKeySharingDeps } from './sharing';
import { SshSharingStore } from './store';
import { bindMessage, loginMessage, signatureMessage, testKey, testSession } from './testing';

import type { SshApprovalRequest } from '../../shared/sshKeys';
import type { DeviceChannelTarget } from '../backends/service';
import type { CloudSshRelayHandlers } from '../remote/sshRelayCloud';

const DEVICE = 'enrolled:account:machine';
const SIGNED = Uint8Array.of(SSH_AGENT.signResponse, 7);
const key = testKey();
const hiddenKey = testKey();
const server = testKey();

let folder: string;
let sharing: SshKeySharing;
beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-sharing-'));
});
afterEach(() => {
    sharing.stop();
    vi.useRealTimers();
    rmSync(folder, { recursive: true, force: true });
});

function fixture(overrides: Partial<SshKeySharingDeps> = {}) {
    const file = path.join(folder, 'sharing.json');
    let handlers: CloudSshRelayHandlers | undefined;
    const connected = new AbortController();
    const targets: DeviceChannelTarget[] = [{ daemonId: DEVICE, deviceKey: 'device-key', connected: connected.signal }];
    const sent: SshRelayDesktopMessage[] = [];
    const replies = new Map<string, (data: string) => void>();
    const openSshRelay = vi.fn(async (_id: string, opened: CloudSshRelayHandlers) => {
        handlers = opened;
        const relay = {
            send: (message: SshRelayDesktopMessage) => {
                sent.push(message);
                if (message.type === 'reply') replies.get(`${message.connection}:${message.seq}`)?.(message.data);
            },
            close: () => undefined,
        };
        return { relay, name: 'build-box' };
    });
    const sign = vi.fn<SshKeySharingDeps['keys']['sign']>(async () => SIGNED);
    const shown: SshApprovalRequest[] = [];
    const askTouchId = vi.fn(async () => undefined);
    sharing = new SshKeySharing({
        store: new SshSharingStore(file),
        backends: { sshRelayTargets: () => targets, openSshRelay },
        keys: {
            list: async () =>
                [key, hiddenKey].map(({ blob }, index) => ({
                    fingerprint: sshFingerprint(blob),
                    blob,
                    name: ['work', 'home'][index]!,
                    type: 'ED25519',
                    source: 'secretive' as const,
                    at: '/agent',
                })),
            sign,
            stop: () => undefined,
        },
        serverName: async blob =>
            blob.length && sshFingerprint(blob) === sshFingerprint(server.blob) ? 'prod' : undefined,
        touchId: { available: () => true, ask: askTouchId },
        focused: () => false,
        changed: () => undefined,
        requestsChanged: (_, added) => added && shown.push(added),
        retryBaseMs: 5,
        ...overrides,
    });
    let clients = 0;
    /** An `ssh` on the device. */
    const client = ({
        origin = { kind: 'chat', id: 'chat', title: 'Deploy' } as SshRelayOrigin,
        host = 'prod',
    } = {}) => {
        const connection = `c${++clients}`;
        let seq = 0;
        handlers!.onMessage({ type: 'open', connection, origin, command: 'ssh deploy@prod', host });
        const ask = async (message: Uint8Array) => {
            const id = seq++;
            // Stays open for a client that is gone, as nobody answers it.
            const reply = new Promise<string>(resolve => replies.set(`${connection}:${id}`, resolve));
            handlers!.onMessage({
                type: 'message',
                connection,
                seq: id,
                data: Buffer.from(message).toString('base64'),
            });
            return Uint8Array.from(Buffer.from(await reply, 'base64'));
        };
        return {
            ask,
            close: () => handlers!.onMessage({ type: 'close', connection }),
            login: async (
                options: {
                    user?: string;
                    on?: typeof server;
                    bind?: boolean;
                    /** An older server, which the signed data does not name. */
                    old?: boolean;
                    forwarded?: boolean;
                    key?: Uint8Array;
                } = {}
            ) => {
                const session = testSession();
                const on = options.on ?? server;
                if (options.bind !== false) await ask(bindMessage(on, session, options.forwarded));
                return ask(
                    loginMessage({
                        key: options.key ?? key.blob,
                        session,
                        user: options.user,
                        server: options.old ? undefined : on.blob,
                    })
                );
            },
        };
    };
    const enable = async (enabled = true) => {
        await sharing.update({ type: 'enabled', enabled });
        await Promise.resolve();
    };
    const question = async (count = 1) => {
        await vi.waitFor(() => expect(shown.length).toBeGreaterThanOrEqual(count));
        return shown[count - 1]!;
    };
    return {
        file,
        targets,
        connected,
        sent,
        openSshRelay,
        sign,
        shown,
        askTouchId,
        client,
        enable,
        question,
        lose: () => handlers!.onClose(),
    };
}

const refused = (reply: Uint8Array) => expect([...reply]).toEqual([SSH_AGENT.failure]);

it('shares nothing until it is switched on, and lets go when it is switched off', async () => {
    const f = fixture();
    sharing.sync();
    expect(f.openSshRelay).not.toHaveBeenCalled();
    expect(await sharing.state()).toMatchObject({ enabled: false, readyDevices: [DEVICE] });
    await f.enable();
    expect(f.openSshRelay).toHaveBeenCalledOnce();
    void f.client().login();
    await f.question();
    await f.enable(false);
    expect(sharing.requests()).toEqual([]);
    expect(f.sign).not.toHaveBeenCalled();
});

it('lists the shared keys and refuses the others', async () => {
    const f = fixture();
    await f.enable();
    await sharing.update({ type: 'key', fingerprint: sshFingerprint(hiddenKey.blob), shared: false });
    const client = f.client();
    const listed = decodeSshAgentKeys(await client.ask(Uint8Array.of(SSH_AGENT.requestIdentities)));
    expect(listed.map(({ comment }) => comment)).toEqual(['work']);
    refused(await client.ask(loginMessage({ key: hiddenKey.blob, session: testSession() })));
    refused(await client.ask(loginMessage({ key: testKey().blob, session: testSession() })));
    // Adding or removing keys.
    refused(await client.ask(Uint8Array.of(19)));
    expect(f.shown).toEqual([]);
});

it('gives the public half of each key, and has none to create or delete', async () => {
    fixture();
    const { keys } = await sharing.state();
    expect(keys.map(({ publicKey }) => publicKey)).toEqual([
        encodeOpenSshPublicKey(key.blob, keys[0]!.name),
        encodeOpenSshPublicKey(hiddenKey.blob, keys[1]!.name),
    ]);
    expect(keys[0]!.publicKey).toMatch(/^ssh-ed25519 [\w+/=]+ work$/);
    await sharing.update({ type: 'createKey' });
    const after = await sharing.update({ type: 'deleteKey', fingerprint: keys[0]!.fingerprint });
    expect(after.keys).toEqual(keys);
});

it('asks with what the server proved, and signs with the bindings of the client', async () => {
    const f = fixture();
    await f.enable();
    const answer = f.client().login();
    const request = await f.question();
    expect(request).toMatchObject({
        deviceName: 'build-box',
        origin: { kind: 'chat', title: 'Deploy' },
        kind: 'login',
        user: 'deploy',
        host: 'prod',
        verified: true,
        known: true,
        command: 'ssh deploy@prod',
        key: { name: 'work', source: 'secretive' },
        remember: ['once', 'chat', 'always'],
    });
    sharing.answer(request.id, { allow: true, remember: 'once' });
    expect(await answer).toEqual(SIGNED);
    expect(f.sign.mock.calls[0]![2]).toHaveLength(1);
    // Once is once.
    const second = f.client().login();
    sharing.answer((await f.question(2)).id, { allow: false, remember: 'once' });
    refused(await second);
});

it('says when only the device names the server, and keeps no answer for one that proved nothing', async () => {
    const f = fixture();
    await f.enable();
    void f.client({ host: 'git\u202ehub.com' }).login({ on: testKey() });
    expect(await f.question()).toMatchObject({ host: 'git hub.com', verified: true, known: false });
    void f.client().login({ bind: false });
    const unproven = await f.question(2);
    expect(unproven).toMatchObject({ host: 'prod', verified: false, known: false, remember: ['once'] });
    expect(() => sharing.answer(unproven.id, { allow: true, remember: 'always' })).toThrow();
});

it('keeps an answer for the same server, account and key, and only in that chat', async () => {
    const f = fixture();
    await f.enable();
    const first = f.client().login();
    const waiting = f.client().login();
    await f.question(2);
    sharing.answer(f.shown[0]!.id, { allow: true, remember: 'chat' });
    // The one that waited with the same question is answered as well.
    expect(await Promise.all([first, waiting, f.client().login()])).toEqual([SIGNED, SIGNED, SIGNED]);
    expect(f.shown).toHaveLength(2);
    void f.client().login({ user: 'root' });
    expect(await f.question(3)).toMatchObject({ user: 'root' });
    void f.client({ origin: { kind: 'chat', id: 'other' } }).login();
    await f.question(4);
    void f.client().login({ on: testKey() });
    await f.question(5);
    expect((await sharing.state()).rules).toEqual([]);
});

it('does not answer a login on an unproven server with what was kept for a proven one', async () => {
    const f = fixture();
    await f.enable();
    const unproven = f.client().login({ bind: false });
    const old = f.client().login({ old: true });
    await f.question(2);
    const proven = f.client().login();
    sharing.answer((await f.question(3)).id, { allow: true, remember: 'always' });
    expect(await proven).toEqual(SIGNED);
    expect(sharing.requests().map(({ id }) => id)).toEqual(f.shown.slice(0, 2).map(({ id }) => id));
    for (const { id } of sharing.requests()) sharing.answer(id, { allow: false, remember: 'once' });
    for (const reply of await Promise.all([unproven, old])) refused(reply);
});

it('does not save the name a device gives an unknown server', async () => {
    const f = fixture();
    await f.enable();
    const unknown = testKey();
    const answer = f.client({ host: 'github.com' }).login({ on: unknown });
    sharing.answer((await f.question()).id, { allow: true, remember: 'always' });
    await answer;
    expect((await sharing.state()).rules).toMatchObject([{ host: sshFingerprint(unknown.blob) }]);
});

it('gives no signature when the key is taken back while its own prompt is open', async () => {
    const f = fixture();
    await f.enable();
    let sign = (_: Uint8Array) => {};
    f.sign.mockImplementationOnce(() => new Promise(resolve => (sign = resolve)));
    const answer = f.client().login();
    sharing.answer((await f.question()).id, { allow: true, remember: 'once' });
    await vi.waitFor(() => expect(f.sign).toHaveBeenCalled());
    await sharing.update({ type: 'key', fingerprint: sshFingerprint(key.blob), shared: false });
    sign(SIGNED);
    refused(await answer);
});

it('lets go of a device that sends without waiting for answers', async () => {
    const f = fixture();
    await f.enable();
    const client = f.client();
    void client.login();
    await f.question();
    for (let i = 0; i < 40; i++) void client.ask(Uint8Array.of(SSH_AGENT.requestIdentities));
    expect(sharing.requests()).toEqual([]);
    await vi.waitFor(() => expect(f.openSshRelay).toHaveBeenCalledTimes(2));
});

it('keeps "always" across launches, refusals too, until it is taken back', async () => {
    const f = fixture();
    await f.enable();
    const answer = f.client().login();
    sharing.answer((await f.question()).id, { allow: false, remember: 'always' });
    refused(await answer);
    refused(await f.client({ origin: { kind: 'terminal', id: 'shell' } }).login());
    expect(f.shown).toHaveLength(1);
    if (process.platform !== 'win32') expect(statSync(f.file).mode & 0o777).toBe(0o600);
    sharing.stop();

    const next = fixture();
    sharing.sync();
    await Promise.resolve();
    refused(await next.client().login());
    const [rule] = (await sharing.state()).rules;
    expect(rule).toMatchObject({ deviceName: 'build-box', allow: false, kind: 'login', host: 'prod', user: 'deploy' });
    await sharing.update({ type: 'forget', rule: rule!.id });
    void next.client().login();
    await next.question();
});

it('takes one refusal for every key the login is tried with', async () => {
    const f = fixture();
    await f.enable();
    const client = f.client();
    const answer = client.login();
    sharing.answer((await f.question()).id, { allow: false, remember: 'once' });
    refused(await answer);
    refused(await client.login({ key: hiddenKey.blob }));
    expect(f.shown).toHaveLength(1);

    const again = f.client().login();
    sharing.answer((await f.question(2)).id, { allow: false, remember: 'always' });
    refused(await again);
    refused(await f.client().login({ key: hiddenKey.blob }));
    expect(f.shown).toHaveLength(2);
});

it('does not take consent for one key as consent for another', async () => {
    const f = fixture();
    await f.enable();
    const answer = f.client().login();
    sharing.answer((await f.question()).id, { allow: true, remember: 'always' });
    await answer;
    void f.client().login({ key: hiddenKey.blob });
    expect(await f.question(2)).toMatchObject({ key: { name: 'home' } });
});

it('refuses a forwarded agent and unknown data without asking', async () => {
    const f = fixture();
    await f.enable();
    refused(await f.client().login({ forwarded: true }));
    refused(await f.client().ask(Uint8Array.of(SSH_AGENT.signRequest, 1, 2)));
    expect(f.shown).toEqual([]);
});

it('asks about git signatures by what they are for', async () => {
    const f = fixture();
    await f.enable();
    const answer = f.client({ origin: { kind: 'git' } }).ask(signatureMessage(key.blob));
    const request = await f.question();
    expect(request).toMatchObject({ kind: 'signature', namespace: 'git', remember: ['once', 'always'] });
    expect(request).not.toHaveProperty('host');
    sharing.answer(request.id, { allow: true, remember: 'always' });
    expect(await answer).toEqual(SIGNED);
    expect(await f.client().ask(signatureMessage(key.blob))).toEqual(SIGNED);
    void f.client().ask(signatureMessage(key.blob, 'file'));
    await f.question(2);
});

it('asks for Touch ID for kept answers as well, and refuses without it', async () => {
    const f = fixture();
    await f.enable();
    await sharing.update({ type: 'touchId', enabled: true });
    const answer = f.client().login();
    sharing.answer((await f.question()).id, { allow: true, remember: 'always' });
    expect(await answer).toEqual(SIGNED);
    f.askTouchId.mockRejectedValueOnce(new Error('canceled'));
    refused(await f.client().login());
    expect(f.askTouchId).toHaveBeenCalledTimes(2);
});

it('withdraws a question whose program is gone, whose key is taken back, or that nobody answers', async () => {
    const f = fixture();
    await f.enable();
    const client = f.client();
    void client.login();
    await f.question();
    client.close();
    expect(sharing.requests()).toEqual([]);

    const taken = f.client().login();
    await f.question(2);
    await sharing.update({ type: 'key', fingerprint: sshFingerprint(key.blob), shared: false });
    refused(await taken);
    await sharing.update({ type: 'key', fingerprint: sshFingerprint(key.blob), shared: true });

    vi.useFakeTimers({ shouldAdvanceTime: true });
    const late = f.client().login();
    await f.question(3);
    await vi.advanceTimersByTimeAsync(SSH_APPROVAL_TIMEOUT_MS);
    refused(await late);
    expect(f.sign).not.toHaveBeenCalled();
});

it('does not let a device bury the user in questions', async () => {
    const f = fixture();
    await f.enable();
    for (let i = 0; i < 8; i++) void f.client().login({ user: `user${i}` });
    await f.question(8);
    refused(await f.client().login({ user: 'ninth' }));
    expect(sharing.requests()).toHaveLength(8);
});

it('counts Touch ID prompts as questions', async () => {
    const f = fixture();
    await f.enable();
    const answer = f.client().login();
    sharing.answer((await f.question()).id, { allow: true, remember: 'always' });
    await answer;
    await sharing.update({ type: 'touchId', enabled: true });
    f.askTouchId.mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 8; i++) void f.client().login();
    await vi.waitFor(() => expect(f.askTouchId).toHaveBeenCalledTimes(8));
    refused(await f.client().login());
    refused(await f.client().login({ user: 'root' }));
    expect(f.askTouchId).toHaveBeenCalledTimes(8);
});

it('forgets what was allowed when another machine or account comes under the same name', async () => {
    const f = fixture();
    await f.enable();
    const answer = f.client().login();
    sharing.answer((await f.question()).id, { allow: true, remember: 'always' });
    await answer;
    f.targets[0] = { ...f.targets[0]!, deviceKey: 'another', connected: new AbortController().signal };
    sharing.sync();
    expect((await sharing.state()).rules).toEqual([]);
    await vi.waitFor(() => expect(f.openSshRelay).toHaveBeenCalledTimes(2));
    void f.client().login();
    await f.question(2);
});

it('opens a lost channel again, but not one the device refused', async () => {
    const f = fixture();
    await f.enable();
    f.lose();
    await vi.waitFor(() => expect(f.openSshRelay).toHaveBeenCalledTimes(2));
    f.openSshRelay.mockRejectedValueOnce(new BrowserRouteError('unsupported', 'no'));
    f.lose();
    await vi.waitFor(() => expect(f.openSshRelay).toHaveBeenCalledTimes(3));
    await new Promise(resolve => setTimeout(resolve, 60));
    sharing.sync();
    expect(f.openSshRelay).toHaveBeenCalledTimes(3);
});

it('tells the devices when the user comes to this Mac', async () => {
    const f = fixture();
    await f.enable();
    sharing.active();
    expect(f.sent).toEqual([{ type: 'active' }]);
});

it('shares nothing when its file cannot be read', async () => {
    writeFileSync(path.join(folder, 'sharing.json'), '{"enabled":true,"devices":{"x":true}}');
    fixture();
    expect(await sharing.state()).toMatchObject({ enabled: false, rules: [], touchId: false });
    expect(readFileSync(path.join(folder, 'sharing.json'), 'utf8')).toContain('"x"');
});
