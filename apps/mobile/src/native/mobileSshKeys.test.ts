import { createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign, verify } from 'node:crypto';
import {
    decodeSshAgentKeys,
    derEcdsaToRawRS,
    encodeEcdsaP256PublicKeyBlob,
    SSH_AGENT,
    SSH_RELAY_ADVERTISE_REVISION,
    SSH_SESSION_BIND,
    SshReader,
    type SshRelayDesktopMessage,
    sshBytes,
    sshMpint,
    sshString,
    sshUint32,
} from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { base64ToBytes, bytesToBase64 } from './base64';
import { MobileSshBindings, MobileSshKeySharing, sshFingerprint, verifySshSignature } from './mobileSshKeys';

import type { NativeHardwareSshKey } from './clowdyNative';
import type { SshRelayHandlers, SshRelayTarget } from './mobileBackends';

const DEVICE = 'enrolled:cloud:machine';
const SETTINGS = 'clowdy:mobile:ssh-keys';

interface HostKey {
    blob: Uint8Array;
    sign: (data: Uint8Array) => Uint8Array;
}

const fromUrl = (value: string | undefined) => new Uint8Array(Buffer.from(value ?? '', 'base64url'));

function point(key: KeyObject): Uint8Array {
    const { x, y } = key.export({ format: 'jwk' });
    return sshBytes(4, fromUrl(x), fromUrl(y));
}

function ecdsaHost(bits: 256 | 384 | 521 = 256): HostKey {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: `P-${bits}` });
    const name = `ecdsa-sha2-nistp${bits}`;
    return {
        blob: sshBytes(sshString(name), sshString(`nistp${bits}`), sshString(point(publicKey))),
        sign: data => {
            const { r, s } = derEcdsaToRawRS(sign(bits === 521 ? 'sha512' : `sha${bits}`, data, privateKey));
            return sshBytes(sshString(name), sshString(sshBytes(sshString(sshMpint(r)), sshString(sshMpint(s)))));
        },
    };
}

function rsaHost(algorithm = 'rsa-sha2-512', hash = 'sha512'): HostKey {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const { e, n } = publicKey.export({ format: 'jwk' });
    return {
        blob: sshBytes(sshString('ssh-rsa'), sshString(sshMpint(fromUrl(e))), sshString(sshMpint(fromUrl(n)))),
        sign: data => sshBytes(sshString(algorithm), sshString(sign(hash, data, privateKey))),
    };
}

function ed25519Host(): HostKey {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
        blob: sshBytes(sshString('ssh-ed25519'), sshString(fromUrl(publicKey.export({ format: 'jwk' }).x))),
        sign: data => sshBytes(sshString('ssh-ed25519'), sshString(sign(null, data, privateKey))),
    };
}

const newSession = () => new Uint8Array(randomBytes(32));

const bindMessage = (host: HostKey, session: Uint8Array, { forwarded = false, signature = host.sign(session) } = {}) =>
    sshBytes(
        SSH_AGENT.extension,
        sshString(SSH_SESSION_BIND),
        sshString(host.blob),
        sshString(session),
        sshString(signature),
        forwarded ? 1 : 0
    );

function loginData(
    key: Uint8Array,
    session: Uint8Array,
    { user = 'deploy', host }: { user?: string; host?: Uint8Array }
) {
    return sshBytes(
        sshString(session),
        50,
        sshString(user),
        sshString('ssh-connection'),
        sshString(host ? 'publickey-hostbound-v00@openssh.com' : 'publickey'),
        1,
        sshString('ecdsa-sha2-nistp256'),
        sshString(key),
        host ? sshString(host) : new Uint8Array()
    );
}

const signMessage = (key: Uint8Array, data: Uint8Array) =>
    sshBytes(SSH_AGENT.signRequest, sshString(key), sshString(data), sshUint32(0));

const server = ecdsaHost();

/** The secure hardware of a phone. */
function hardware() {
    const pairs = new Map<string, { key: NativeHardwareSshKey; privateKey: KeyObject }>();
    const create = (name: string) => {
        const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const key: NativeHardwareSshKey = {
            id: `key-${pairs.size + 1}-${name.length}`,
            name,
            publicKeyPointBase64: bytesToBase64(point(publicKey)),
            backing: 'secure-enclave',
            createdAt: pairs.size,
        };
        pairs.set(key.id, { key, privateKey });
        return key;
    };
    const signNow = (id: string, dataBase64: string) => ({
        signatureDerBase64: sign('sha256', base64ToBytes(dataBase64), pairs.get(id)!.privateKey).toString('base64'),
    });
    return {
        create,
        signNow,
        native: {
            sshKeyCapabilities: vi.fn(async () => ({
                supported: true,
                biometric: 'faceId' as 'faceId' | 'touchId' | 'biometrics' | 'none',
                hardwareBacked: true,
            })),
            sshKeyList: vi.fn(async () => ({ keys: [...pairs.values()].map(({ key }) => key) })),
            sshKeyCreate: vi.fn(async ({ name }: { name: string }) => ({ key: create(name) })),
            sshKeyDelete: vi.fn(async ({ id }: { id: string }) => void pairs.delete(id)),
            sshKeySign: vi.fn(async ({ id, dataBase64 }: { id: string; dataBase64: string; prompt: string }) =>
                signNow(id, dataBase64)
            ),
        },
    };
}

const blobOf = (key: NativeHardwareSshKey) => encodeEcdsaP256PublicKeyBlob(base64ToBytes(key.publicKeyPointBase64));

const stops: (() => void)[] = [];
afterEach(() => {
    for (const stop of stops.splice(0)) stop();
});

async function fixture({
    revision = SSH_RELAY_ADVERTISE_REVISION,
    enabled = true,
    keys = ['work'],
    saved = new Map<string, string>(),
    phone = hardware(),
    connected = true,
    biometric = 'touchId',
    push = true,
    maxInactiveMs,
}: {
    revision?: number;
    enabled?: boolean;
    keys?: string[];
    saved?: Map<string, string>;
    phone?: ReturnType<typeof hardware>;
    connected?: boolean;
    biometric?: 'faceId' | 'touchId';
    push?: boolean | undefined | 'unknown';
    maxInactiveMs?: number;
} = {}) {
    phone.native.sshKeyCapabilities.mockResolvedValue({ supported: true, biometric, hardwareBacked: true });
    let pushState = push;
    const made = keys.map(name => phone.create(name));
    let targets: SshRelayTarget[] = [];
    const changes = new Set<() => void>();
    const signOuts = new Set<(connectionId: string) => void>();
    const setTarget = (change: Partial<SshRelayTarget> | null = {}) => {
        targets = change
            ? [
                  {
                      daemonId: DEVICE,
                      machineId: 'machine',
                      deviceKey: 'backend:user:machine',
                      name: 'build-box',
                      revision,
                      connected: new AbortController().signal,
                      ...change,
                  },
              ]
            : [];
        for (const listener of changes) listener();
    };
    if (connected) setTarget();
    const sockets: { sent: SshRelayDesktopMessage[]; handlers: SshRelayHandlers; closed: boolean }[] = [];
    const replies = new Map<string, (data: string) => void>();
    const openSshRelay = vi.fn(async (_id: string, handlers: SshRelayHandlers, signal: AbortSignal) => {
        const socket = { sent: [] as SshRelayDesktopMessage[], handlers, closed: false };
        sockets.push(socket);
        const close = () => {
            if (socket.closed) return;
            socket.closed = true;
            handlers.onClose();
        };
        signal.addEventListener('abort', close);
        handlers.onOpen({
            send: message => {
                if (socket.closed) return;
                socket.sent.push(message);
                if (message.type === 'reply') replies.get(`${message.connection}:${message.seq}`)?.(message.data);
            },
            close,
        });
    });
    const ensureMachine = vi.fn(async (_machineId: string) => {
        setTarget();
        return true;
    });
    const sharing = new MobileSshKeySharing({
        native: phone.native,
        backends: {
            sshRelayTargets: () => targets,
            onSshRelayChange: listener => {
                changes.add(listener);
                return () => void changes.delete(listener);
            },
            onBeforeSignOut: listener => {
                const call = (id: string) => listener(id, () => undefined);
                signOuts.add(call);
                return () => void signOuts.delete(call);
            },
            openSshRelay,
            ensureMachine,
        },
        preferences: {
            get: async ({ key }) => ({ value: saved.get(key) ?? null }),
            set: async ({ key, value }) => void saved.set(key, value),
        },
        defaultName: () => 'iPhone',
        retryBaseMs: 5,
        settleMs: 5,
        maxInactiveMs,
    });
    const { bridge } = sharing;
    const stop = sharing.start({ isPushActive: () => (pushState === 'unknown' ? undefined : pushState) });
    stops.push(stop);
    await bridge.state();
    if (enabled) await bridge.update({ type: 'enabled', enabled: true });
    if (enabled && connected) await vi.waitFor(() => expect(sockets.at(-1)?.sent.length).toBeGreaterThan(0));
    let clients = 0;
    /** An `ssh` on the device. */
    const client = ({ id = 'chat', host = 'prod' as string | undefined } = {}) => {
        const connection = `c${++clients}-${sockets.length}`;
        const { handlers } = sockets.at(-1)!;
        let seq = 0;
        handlers.onMessage({
            type: 'open',
            connection,
            origin: { kind: 'chat', id, title: 'Deploy' },
            command: 'ssh deploy@prod',
            ...(host && { host }),
        });
        const ask = async (message: Uint8Array) => {
            const at = seq++;
            const reply = new Promise<string>(resolve => replies.set(`${connection}:${at}`, resolve));
            handlers.onMessage({ type: 'message', connection, seq: at, data: bytesToBase64(message) });
            return base64ToBytes(await reply);
        };
        const login = async ({
            key = blobOf(made[0]!),
            user = 'deploy',
            on = server,
            bind = true,
        }: {
            key?: Uint8Array;
            user?: string;
            on?: HostKey;
            bind?: boolean;
        } = {}) => {
            const session = newSession();
            if (bind) await ask(bindMessage(on, session));
            return ask(signMessage(key, loginData(key, session, { user, host: on.blob })));
        };
        return { ask, login };
    };
    const question = async (count = 1) => {
        let found = await bridge.requests();
        await vi.waitFor(async () => {
            found = await bridge.requests();
            expect(found).toHaveLength(count);
        });
        return found.at(-1)!;
    };
    return {
        ...phone,
        sharing,
        bridge,
        made,
        saved,
        sockets,
        openSshRelay,
        ensureMachine,
        setTarget,
        client,
        question,
        stop,
        setPush: (next: boolean) => {
            pushState = next;
            sharing.pushChanged();
        },
        signOut: (id: string) => signOuts.forEach(call => void call(id)),
        settings: () => JSON.parse(saved.get(SETTINGS)!) as Record<string, any>,
        allow: async (remember: 'once' | 'chat' | 'always' = 'once') =>
            bridge.answer((await question()).id, { allow: true, remember }),
    };
}

const refused = (reply: Uint8Array) => expect([...reply]).toEqual([SSH_AGENT.failure]);
const signed = (reply: Uint8Array) => expect(reply[0]).toBe(SSH_AGENT.signResponse);
const advertised = (sent: SshRelayDesktopMessage[]) =>
    sent.flatMap(message => (message.type === 'advertise' ? [message.keys.map(({ comment }) => comment)] : []));

describe('session binding', () => {
    it.each([
        ['P-256', ecdsaHost()],
        ['P-384', ecdsaHost(384)],
        ['P-521', ecdsaHost(521)],
        ['RSA SHA-512', rsaHost()],
        ['RSA SHA-256', rsaHost('rsa-sha2-256', 'sha256')],
        ['Ed25519', ed25519Host()],
    ])('verifies a %s host key and nothing it did not sign', async (_, host) => {
        // ECDSA numbers vary in length, which the format has to allow for.
        for (let i = 0; i < 20; i++) {
            const session = newSession();
            expect(await verifySshSignature(host.blob, session, host.sign(session))).toBe(true);
        }
        const session = newSession();
        expect(await verifySshSignature(host.blob, newSession(), host.sign(session))).toBe(false);
        expect(await verifySshSignature(host.blob, session, new Uint8Array(3))).toBe(false);
    });

    it('refuses SHA-1, unknown and mixed-up keys', async () => {
        const session = newSession();
        const old = rsaHost('ssh-rsa', 'sha1');
        expect(await verifySshSignature(old.blob, session, old.sign(session))).toBe(false);
        expect(await verifySshSignature(rsaHost().blob, session, server.sign(session))).toBe(false);
        expect(await verifySshSignature(sshString('ssh-dss'), session, server.sign(session))).toBe(false);
        expect(await verifySshSignature(new Uint8Array(), session, server.sign(session))).toBe(false);
    });

    it('keeps one server for a session, takes no forwarded binding and stops at sixteen', async () => {
        const bindings = new MobileSshBindings();
        const session = newSession();
        expect(await bindings.add(bindMessage(server, session))).toBe(true);
        expect(await bindings.add(bindMessage(ecdsaHost(), session))).toBe(false);
        expect(bindings.hostOf(session)).toEqual(server.blob);
        for (let i = 1; i < 16; i++) expect(await bindings.add(bindMessage(server, newSession()))).toBe(true);
        expect(await bindings.add(bindMessage(server, newSession()))).toBe(false);
        expect(bindings.forwarded).toBe(false);
        expect(await bindings.add(bindMessage(server, newSession(), { forwarded: true }))).toBe(false);
        expect(bindings.forwarded).toBe(true);
    });
});

describe('keys', () => {
    it('describes the phone and writes each key for authorized_keys', async () => {
        const f = await fixture({ enabled: false, biometric: 'faceId' });
        const state = await f.bridge.state();
        const fingerprint = await sshFingerprint(blobOf(f.made[0]!));
        expect(state).toMatchObject({
            supported: true,
            enabled: false,
            readyDevices: [DEVICE],
            touchId: true,
            touchIdAvailable: true,
            deviceKind: 'phone',
            canManageKeys: true,
            biometricLabel: 'faceId',
            biometricAlwaysRequired: true,
            keys: [{ fingerprint, name: 'work', type: 'ECDSA', source: 'secure-enclave', shared: true }],
        });
        expect(fingerprint).toMatch(/^SHA256:[\w+/]{43}$/);
        expect(state.keys[0]!.publicKey).toBe(
            `ecdsa-sha2-nistp256 ${Buffer.from(blobOf(f.made[0]!)).toString('base64')} work`
        );
        // No screen lock yet: the keys stay in reach.
        f.native.sshKeyCapabilities.mockResolvedValue({ supported: false, biometric: 'faceId', hardwareBacked: true });
        expect(await f.bridge.state()).toMatchObject({
            supported: true,
            touchIdAvailable: false,
            keys: [{ name: 'work' }],
        });
        f.native.sshKeyCreate.mockRejectedValueOnce(new Error('Set a passcode to create an SSH key'));
        await expect(f.bridge.update({ type: 'createKey' })).rejects.toThrow('Set a passcode');
        f.native.sshKeyCapabilities.mockResolvedValue({ supported: false, biometric: 'none', hardwareBacked: false });
        expect(await f.bridge.state()).toMatchObject({ supported: false, biometricLabel: 'biometrics' });
    });

    it('names new keys after the phone without repeating a name, and offers them at once', async () => {
        const f = await fixture({ keys: [] });
        const changed = vi.fn();
        f.bridge.onChanged(changed);
        await Promise.all([f.bridge.update({ type: 'createKey' }), f.bridge.update({ type: 'createKey' })]);
        await f.bridge.update({ type: 'createKey', name: ' spare\n' });
        const { keys } = await f.bridge.update({ type: 'createKey' });
        expect(keys.map(({ name }) => name)).toEqual(['iPhone', 'iPhone 2', 'spare', 'iPhone 3']);
        expect(advertised(f.sockets[0]!.sent).at(-1)).toEqual(['iPhone', 'iPhone 2', 'spare', 'iPhone 3']);
        expect(changed.mock.lastCall![0].keys).toHaveLength(4);
    });

    it('deletes a key with its answers and its waiting request', async () => {
        const f = await fixture({ keys: ['work', 'home'] });
        const first = f.client().login();
        await f.allow('always');
        signed(await first);
        const waiting = f.client().login({ user: 'root' });
        await f.question();
        const fingerprint = await sshFingerprint(blobOf(f.made[0]!));
        const state = await f.bridge.update({ type: 'deleteKey', fingerprint });
        refused(await waiting);
        expect(f.native.sshKeyDelete).toHaveBeenCalledWith({ id: f.made[0]!.id });
        expect(state.keys.map(({ name }) => name)).toEqual(['home']);
        expect(state.rules).toEqual([]);
        expect(advertised(f.sockets[0]!.sent).at(-1)).toEqual(['home']);
        refused(await f.client().login());
    });

    it('does not take keys back from devices when they cannot be read', async () => {
        const f = await fixture({ enabled: false });
        f.native.sshKeyList.mockRejectedValue(new Error('Locked'));
        const next = await fixture({ saved: f.saved, phone: f, keys: [] });
        expect(next.sockets[0]!.sent).toEqual([{ type: 'hello', version: 1, clientId: f.settings().clientId }]);
        await expect(next.bridge.update({ type: 'createKey' })).rejects.toThrow();
    });
});

describe('signing', () => {
    it('asks with what the server proved and returns a signature OpenSSH accepts', async () => {
        const f = await fixture();
        const key = blobOf(f.made[0]!);
        const client = f.client();
        const listed = decodeSshAgentKeys(await client.ask(Uint8Array.of(SSH_AGENT.requestIdentities)));
        expect(listed).toEqual([{ blob: key, comment: 'work' }]);
        const session = newSession();
        expect([...(await client.ask(bindMessage(server, session)))]).toEqual([SSH_AGENT.success]);
        const data = loginData(key, session, { host: server.blob });
        const reply = client.ask(signMessage(key, data));
        const request = await f.question();
        expect(request).toMatchObject({
            deviceName: 'build-box',
            origin: { kind: 'chat', title: 'Deploy' },
            kind: 'login',
            user: 'deploy',
            host: 'prod',
            hostFingerprint: await sshFingerprint(server.blob),
            verified: true,
            known: false,
            command: 'ssh deploy@prod',
            key: { name: 'work', source: 'secure-enclave' },
            remember: ['once', 'chat', 'always'],
        });
        expect(f.native.sshKeySign).not.toHaveBeenCalled();
        await f.bridge.answer(request.id, { allow: true, remember: 'once' });

        const response = new SshReader(await reply);
        expect(response.byte()).toBe(SSH_AGENT.signResponse);
        const signature = new SshReader(response.string());
        expect(response.left).toBe(0);
        expect(signature.text()).toBe('ecdsa-sha2-nistp256');
        const numbers = new SshReader(signature.string());
        const raw = Buffer.alloc(64);
        for (const end of [32, 64]) {
            const number = Buffer.from(numbers.string());
            const digits = number[0] === 0 ? number.subarray(1) : number;
            digits.copy(raw, end - digits.length);
        }
        const [x, y] = [key.slice(-64, -32), key.slice(-32)].map(part => Buffer.from(part).toString('base64url'));
        const publicKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
        expect(verify('sha256', data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, raw)).toBe(true);
        // The prompt does not repeat a name only the device gave.
        expect(f.native.sshKeySign.mock.calls[0]![0].prompt).toContain(request.hostFingerprint);
    });

    it('trusts no server it has no valid binding of', async () => {
        const f = await fixture();
        const key = blobOf(f.made[0]!);
        const loginAfter = async (bind: (session: Uint8Array) => Uint8Array) => {
            const client = f.client();
            const session = newSession();
            const bound = await client.ask(bind(session));
            return { bound, reply: client.ask(signMessage(key, loginData(key, session, { host: server.blob }))) };
        };
        const bad = await loginAfter(session => bindMessage(server, session, { signature: server.sign(newSession()) }));
        refused(bad.bound);
        const request = await f.question();
        expect(request).toMatchObject({ verified: false, known: false, remember: ['once'] });
        await expect(f.bridge.answer(request.id, { allow: true, remember: 'always' })).rejects.toThrow();
        await f.bridge.answer(request.id, { allow: true, remember: 'once' });
        signed(await bad.reply);
        // A name nobody proved is not remembered.
        expect(f.settings().knownHosts).toEqual({});

        refused(await (await loginAfter(session => bindMessage(ecdsaHost(), session))).reply);
        refused(await (await loginAfter(session => bindMessage(server, session, { forwarded: true }))).reply);
        expect(await f.bridge.requests()).toEqual([]);
    });

    it('signs for git, and refuses data nobody can explain or a key that is hidden', async () => {
        const f = await fixture();
        const key = blobOf(f.made[0]!);
        const data = sshBytes(
            new TextEncoder().encode('SSHSIG'),
            sshString('git'),
            sshString(''),
            sshString('sha512'),
            sshString(newSession())
        );
        const reply = f.client().ask(signMessage(key, data));
        expect(await f.question()).toMatchObject({ kind: 'signature', namespace: 'git', verified: true });
        await f.allow();
        signed(await reply);
        refused(await f.client().ask(signMessage(key, newSession())));
        refused(await f.client().ask(Uint8Array.of(19)));
        await f.bridge.update({ type: 'key', fingerprint: await sshFingerprint(key), shared: false });
        refused(await f.client().login());
    });

    it('remembers a server by name after the user let a proven login through', async () => {
        const f = await fixture();
        const first = f.client().login();
        await f.allow();
        signed(await first);
        const second = f.client({ host: 'other-name' }).login({ user: 'root' });
        expect(await f.question()).toMatchObject({ host: 'prod', known: true, verified: true });
        await f.allow('always');
        signed(await second);
        expect(f.native.sshKeySign.mock.calls[1]![0].prompt).toContain('prod');
        expect((await f.bridge.state()).rules).toMatchObject([{ host: 'prod', user: 'root', deviceName: 'build-box' }]);
        const denied = f.client({ host: 'evil' }).login({ on: ecdsaHost() });
        await f.bridge.answer((await f.question()).id, { allow: false, remember: 'once' });
        refused(await denied);
        expect(Object.values(f.settings().knownHosts)).toEqual(['prod']);
    });

    it('keeps an answer once, for a chat or always, with a biometric prompt each time', async () => {
        const f = await fixture();
        const first = f.client().login();
        const same = f.client().login();
        await f.question(2);
        await f.bridge.answer((await f.bridge.requests())[0]!.id, { allow: true, remember: 'chat' });
        for (const reply of await Promise.all([first, same, f.client().login()])) signed(reply);
        expect(f.native.sshKeySign).toHaveBeenCalledTimes(3);
        const elsewhere = f.client({ id: 'other' }).login();
        await f.allow('always');
        signed(await elsewhere);
        signed(await f.client({ id: 'third' }).login());
        f.stop();

        const next = await fixture({ saved: f.saved, phone: f, keys: [], enabled: false });
        await vi.waitFor(() => expect(next.sockets).toHaveLength(1));
        signed(await next.client().login({ key: blobOf(f.made[0]!) }));
        const [rule] = (await next.bridge.state()).rules;
        await next.bridge.update({ type: 'forget', rule: rule!.id });
        void next.client().login({ key: blobOf(f.made[0]!) });
        await next.question();
    });

    it('shows every request in the app before Face ID, whatever was allowed before', async () => {
        const f = await fixture();
        const first = f.client().login();
        await f.allow('always');
        signed(await first);
        const no = f.client().login({ user: 'root' });
        await f.bridge.answer((await f.question()).id, { allow: false, remember: 'always' });
        refused(await no);
        f.native.sshKeyCapabilities.mockResolvedValue({ supported: true, biometric: 'faceId', hardwareBacked: true });
        const second = f.client().login();
        const third = f.client().login();
        await f.question(2);
        expect(f.native.sshKeySign).toHaveBeenCalledTimes(1);
        const [request] = await f.bridge.requests();
        expect(request).toMatchObject({ verified: true, remember: ['once'] });
        await expect(f.bridge.answer(request!.id, { allow: true, remember: 'always' })).rejects.toThrow();
        await f.bridge.answer(request!.id, { allow: true, remember: 'once' });
        signed(await Promise.race([second, third]));
        // The other one still waits for its own answer.
        await f.allow();
        for (const reply of await Promise.all([second, third])) signed(reply);
        refused(await f.client().login({ user: 'root' }));
    });

    it('forgets what was allowed when another account or machine is behind the device', async () => {
        const f = await fixture();
        const first = f.client().login();
        await f.allow('always');
        signed(await first);
        f.setTarget({ deviceKey: 'backend:someone-else:machine' });
        await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
        expect((await f.bridge.state()).rules).toEqual([]);
        void f.client().login();
        await f.question();
    });

    it('shows one biometric prompt at a time and survives a cancelled one', async () => {
        const f = await fixture();
        const prompts: { resolve: () => void; reject: (error: Error) => void }[] = [];
        f.native.sshKeySign.mockImplementation(
            ({ id, dataBase64 }) =>
                new Promise((resolve, reject) =>
                    prompts.push({ resolve: () => resolve(f.signNow(id, dataBase64)), reject })
                )
        );
        const first = f.client().login({ user: 'a' });
        await f.question(1);
        const second = f.client().login({ user: 'b' });
        await f.question(2);
        const third = f.client().login({ user: 'c' });
        await f.question(3);
        for (const { id } of await f.bridge.requests()) await f.bridge.answer(id, { allow: true, remember: 'once' });
        await vi.waitFor(() => expect(prompts).toHaveLength(1));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(prompts).toHaveLength(1);
        prompts[0]!.reject(new Error('Cancelled'));
        refused(await first);
        await vi.waitFor(() => expect(prompts).toHaveLength(2));
        prompts[1]!.reject(new Error('Open Clowdy to confirm the SSH request'));
        refused(await second);
        await vi.waitFor(() => expect(prompts).toHaveLength(3));
        prompts[2]!.resolve();
        signed(await third);
    });

    it('gives no signature for a key taken back while its prompt is open', async () => {
        const f = await fixture();
        let finish = () => {};
        f.native.sshKeySign.mockImplementation(
            ({ id, dataBase64 }) => new Promise(resolve => (finish = () => resolve(f.signNow(id, dataBase64))))
        );
        const reply = f.client().login();
        await f.allow();
        await vi.waitFor(() => expect(f.native.sshKeySign).toHaveBeenCalled());
        await f.bridge.update({ type: 'key', fingerprint: await sshFingerprint(blobOf(f.made[0]!)), shared: false });
        finish();
        refused(await reply);
    });

    it('asks at most eight questions for a device and lets go of one that floods it', async () => {
        const f = await fixture();
        const replies = Array.from({ length: 9 }, (_, index) => f.client().login({ user: `u${index}` }));
        refused(await Promise.race(replies));
        await f.question(8);
        const client = f.client();
        void client.login({ bind: false });
        for (let i = 0; i < 40; i++) void client.ask(Uint8Array.of(SSH_AGENT.requestIdentities));
        expect(f.sockets[0]!.closed).toBe(true);
        expect(await f.bridge.requests()).toEqual([]);
        await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
    });
});

describe('channels', () => {
    it('advertises its keys to a device that can call it back, and takes them back when switched off', async () => {
        const f = await fixture();
        const { clientId } = f.settings();
        expect(clientId).toMatch(/^[\w-]{1,100}$/);
        const { sent } = f.sockets[0]!;
        expect(sent).toEqual([
            { type: 'hello', version: 1, clientId },
            {
                type: 'advertise',
                clientId,
                keys: [{ blob: bytesToBase64(blobOf(f.made[0]!)), comment: 'work' }],
                wakeable: true,
            },
        ]);
        const fingerprint = await sshFingerprint(blobOf(f.made[0]!));
        await f.bridge.update({ type: 'key', fingerprint, shared: false });
        await f.bridge.update({ type: 'key', fingerprint, shared: true });
        expect(advertised(sent)).toEqual([['work'], [], ['work']]);
        await f.bridge.update({ type: 'enabled', enabled: false });
        expect(sent.at(-1)).toEqual({ type: 'advertise', clientId, keys: [], wakeable: true });
        expect(f.sockets[0]!.closed).toBe(true);
        f.setTarget();
        expect(f.sockets).toHaveLength(1);
    });

    it('takes its keys back later from a device that was away when sharing was switched off', async () => {
        const f = await fixture();
        f.setTarget(null);
        expect(f.sockets[0]!.closed).toBe(true);
        await f.bridge.update({ type: 'enabled', enabled: false });
        f.setTarget();
        await vi.waitFor(() => expect(f.sockets[1]?.closed).toBe(true));
        expect(advertised(f.sockets[1]!.sent)).toEqual([[]]);
        f.setTarget();
        expect(f.sockets).toHaveLength(2);
    });

    it('takes its keys back before signing out', async () => {
        const f = await fixture();
        f.signOut('other');
        expect(advertised(f.sockets[0]!.sent)).toEqual([['work']]);
        f.signOut('cloud');
        expect(advertised(f.sockets[0]!.sent)).toEqual([['work'], []]);
    });

    it('sends an older device only what it knows', async () => {
        const f = await fixture({ revision: SSH_RELAY_ADVERTISE_REVISION - 1 });
        await f.bridge.update({ type: 'createKey' });
        await f.bridge.update({ type: 'enabled', enabled: false });
        expect(f.sockets[0]!.sent).toEqual([{ type: 'hello', version: 1 }, { type: 'active' }]);
        expect(f.sockets[0]!.closed).toBe(true);
    });

    it('closes in the background without taking keys back, and returns in the foreground', async () => {
        const f = await fixture();
        f.sharing.setActive(false);
        expect(f.sockets[0]!.closed).toBe(true);
        expect(advertised(f.sockets[0]!.sent)).toEqual([['work']]);
        expect(await f.bridge.requests()).toEqual([]);
        // Neither a change of devices nor the network opens it while the app is away.
        f.setTarget();
        f.sharing.wake();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(f.sockets).toHaveLength(1);
        f.sharing.setActive(true);
        await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
        expect(advertised(f.sockets[1]!.sent)).toEqual([['work']]);
    });

    it('keeps an open question through a brief interruption, and closes after the answer of an app that was left', async () => {
        const f = await fixture();
        const first = f.client().login();
        await f.question();
        f.sharing.setActive(false);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(f.sockets[0]!.closed).toBe(false);
        f.sharing.setActive(true);
        await f.allow();
        signed(await first);
        const second = f.client().login();
        await f.question();
        f.sharing.setActive(false);
        await f.bridge.answer((await f.question()).id, { allow: false, remember: 'once' });
        refused(await second);
        await vi.waitFor(() => expect(f.sockets[0]!.closed).toBe(true));
        expect(f.sockets).toHaveLength(1);
    });

    it('does not wait for an open question for ever', async () => {
        const f = await fixture({ maxInactiveMs: 30 });
        void f.client().login();
        await f.question();
        f.sharing.setActive(false);
        expect(f.sockets[0]!.closed).toBe(false);
        await vi.waitFor(() => expect(f.sockets[0]!.closed).toBe(true));
        expect(await f.bridge.requests()).toEqual([]);
    });

    it('offers to be called only where pushes arrive, and tells when that changes', async () => {
        const f = await fixture({ push: false });
        const wakeable = () =>
            f.sockets.at(-1)!.sent.flatMap(message => (message.type === 'advertise' ? [message.wakeable] : []));
        expect(wakeable()).toEqual([false]);
        expect(f.settings().advertisedTo).toEqual([]);
        f.setPush(true);
        expect(wakeable()).toEqual([false, true]);
        expect(advertised(f.sockets[0]!.sent)).toEqual([['work'], ['work']]);
        await vi.waitFor(() => expect(f.settings().advertisedTo).toEqual([DEVICE]));
        f.stop();

        // A new launch does not take that back before the backend has answered.
        const next = await fixture({ saved: f.saved, phone: f, keys: [], push: 'unknown' });
        expect(next.sockets[0]!.sent.at(-1)).toMatchObject({ type: 'advertise', wakeable: true });
        next.setPush(false);
        expect(next.sockets[0]!.sent.at(-1)).toMatchObject({ type: 'advertise', wakeable: false });
    });

    it('sends the signature when the prompt itself made the app inactive', async () => {
        const f = await fixture();
        f.native.sshKeySign.mockImplementation(async ({ id, dataBase64 }) => {
            f.sharing.setActive(false);
            await new Promise(resolve => setTimeout(resolve, 20));
            return f.signNow(id, dataBase64);
        });
        const first = f.client().login();
        await f.allow();
        signed(await first);
        f.sharing.setActive(true);
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(f.sockets[0]!.closed).toBe(false);
        // Left for real during the prompt.
        const second = f.client().login();
        await f.allow();
        signed(await second);
        await vi.waitFor(() => expect(f.sockets[0]!.closed).toBe(true));
    });

    it('connects the machine a tapped push names, trying again until it is there', async () => {
        const f = await fixture({ connected: false });
        f.sharing.setActive(false);
        f.ensureMachine.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Offline'));
        f.sharing.wake('machine');
        await vi.waitFor(() => expect(f.sockets).toHaveLength(1));
        expect(f.ensureMachine.mock.calls).toEqual([['machine'], ['machine'], ['machine']]);
        const reply = f.client().login();
        await f.allow();
        signed(await reply);
    });

    it('connects nothing for a push while sharing is off', async () => {
        const f = await fixture({ connected: false, enabled: false });
        f.sharing.wake('machine');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(f.ensureMachine).not.toHaveBeenCalled();
    });

    it('opens a lost channel again and at once when woken', async () => {
        const f = await fixture();
        f.sockets[0]!.handlers.onClose();
        await vi.waitFor(() => expect(f.sockets).toHaveLength(2));
        f.openSshRelay.mockRejectedValueOnce(new Error('Refused'));
        f.sockets[1]!.handlers.onClose();
        f.sharing.wake();
        await vi.waitFor(() => expect(f.sockets).toHaveLength(3));
    });

    it('shares nothing when its settings cannot be understood', async () => {
        const f = await fixture({
            saved: new Map([[SETTINGS, '{"enabled":"yes","rules":[{"allow":true}]}']]),
            enabled: false,
        });
        expect(await f.bridge.state()).toMatchObject({ enabled: false, rules: [] });
        expect(f.openSshRelay).not.toHaveBeenCalled();
    });
});
