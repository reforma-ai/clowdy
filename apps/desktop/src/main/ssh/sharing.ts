import { randomUUID } from 'node:crypto';
import {
    encodeOpenSshPublicKey,
    encodeSshAgentKeys,
    MAX_SSH_RELAY_CONNECTIONS,
    SSH_AGENT,
    SSH_AGENT_FAILURE,
    SSH_AGENT_SUCCESS,
    SSH_APPROVAL_TIMEOUT_MS,
    type SshRelayDeviceMessage,
} from '@clowdy/protocol';

import { BrowserRouteError } from '../backends/service';
import { readSshSignRequest, SshBindings, sshFingerprint } from './request';
import { type SshSharingStore, type SshSubject, sameRequest, sameSubject } from './store';

import type { SshApprovalAnswer, SshApprovalRequest, SshSharingState, SshSharingUpdate } from '../../shared/sshKeys';
import type { BackendService, DeviceChannelTarget } from '../backends/service';
import type { CloudSshRelay } from '../remote/sshRelayCloud';
import type { SshKey, SshKeySources } from './keySources';

/** Time for the key's own prompt, after the user has answered ours. */
const SIGN_TIMEOUT_MS = 45_000;
const KEYS_FRESH_MS = 5_000;
/** Dialogs and Touch ID prompts one device can have waiting. More are refused, so a device cannot bury the user in them. */
const MAX_WAITING = 8;
/** Messages of one client that wait for their turn. An SSH client sends the next one after the answer. */
const MAX_QUEUED = 32;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** A channel that stayed open this long was a good one, and the next loss is tried again at once. */
const STABLE_MS = 5_000;

type OpenMessage = Extract<SshRelayDeviceMessage, { type: 'open' }>;

/** An agent can list a key under a name that fits no such line, and that key must not take the whole list away. */
function publicKeyLine(blob: Uint8Array, name: string): string | undefined {
    try {
        return encodeOpenSshPublicKey(blob, name);
    } catch {
        return undefined;
    }
}

/** One `ssh` or `git` on a device. */
interface Client {
    about: OpenMessage;
    bindings: SshBindings;
    /** What the user refused. A client then tries its next key, which would only ask the same again. */
    refused: SshSubject[];
    queue: Promise<void>;
    queued: number;
    abort: AbortController;
}

interface Channel {
    target: DeviceChannelTarget;
    abort: AbortController;
    clients: Map<string, Client>;
    relay?: CloudSshRelay;
}

interface Waiting {
    request: SshApprovalRequest;
    subject: SshSubject;
    chat: string | undefined;
    settle: (allow: boolean) => void;
}

export interface SshKeySharingDeps {
    store: SshSharingStore;
    backends: Pick<BackendService, 'sshRelayTargets' | 'openSshRelay'>;
    keys: Pick<SshKeySources, 'list' | 'sign' | 'stop'>;
    /** The name this Mac knows a server's key by. */
    serverName: (key: Uint8Array, claimed?: string) => Promise<string | undefined>;
    touchId: { available: () => boolean; ask: (request: SshApprovalRequest) => Promise<void> };
    /** Whether the user is at the app now. */
    focused: () => boolean;
    changed: (state: SshSharingState) => void;
    requestsChanged: (requests: SshApprovalRequest[], added?: SshApprovalRequest) => void;
    retryBaseMs?: number;
}

/**
 * Lends this Mac's SSH keys to the user's own devices, once that is switched on. A device sends what its programs ask an SSH agent; the answer is a signature or a refusal and never a key. What
 * the device says about a request is shown as its word. Which server a login is for is read from the request itself.
 */
export class SshKeySharing {
    readonly #deps: SshKeySharingDeps;
    readonly #channels = new Map<string, Channel>();
    readonly #retries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>();
    /** Connections whose device refused the channel: another try would be refused as well. */
    readonly #refused = new WeakSet<AbortSignal>();
    readonly #waiting = new Map<string, Waiting>();
    /** The device of each open Touch ID prompt. */
    readonly #prompts = new Map<symbol, string>();
    /** Answers kept for one chat or terminal, until the app quits. */
    #chatRules: { chat: string; allow: boolean; subject: SshSubject }[] = [];
    #keys: { at: number; list: Promise<SshKey[]> } | undefined;
    #stopped = false;

    constructor(deps: SshKeySharingDeps) {
        this.#deps = deps;
    }

    async state(): Promise<SshSharingState> {
        const { store, backends, touchId } = this.#deps;
        const keys = await this.#listKeys(true);
        const { enabled, devices, hiddenKeys, rules, touchId: askTouchId } = store.value;
        return {
            supported: true,
            enabled,
            readyDevices: backends.sshRelayTargets().map(target => target.daemonId),
            keys: keys.map(({ fingerprint, name, type, source, blob }) => ({
                fingerprint,
                name,
                type,
                source,
                shared: !hiddenKeys.includes(fingerprint),
                publicKey: publicKeyLine(blob, name),
            })),
            rules: rules.map(({ id, allow, host, subject }) => ({
                id,
                allow,
                kind: subject.kind,
                deviceId: subject.deviceId,
                deviceName: devices[subject.deviceId]?.name ?? '',
                ...(subject.kind === 'login' && { host: host ?? subject.server, user: subject.user }),
            })),
            touchId: askTouchId,
            touchIdAvailable: touchId.available(),
        };
    }

    async update(update: SshSharingUpdate): Promise<SshSharingState> {
        const { store } = this.#deps;
        const { hiddenKeys, rules } = store.value;
        if (update.type === 'enabled') {
            store.save({ enabled: update.enabled });
            this.sync();
        } else if (update.type === 'key') {
            const others = hiddenKeys.filter(key => key !== update.fingerprint);
            store.save({ hiddenKeys: update.shared ? others : [...others, update.fingerprint] });
            // A request already on the screen is for a key the user has just taken back.
            if (!update.shared) this.#refuse(waiting => waiting.subject.key === update.fingerprint);
        } else if (update.type === 'touchId') store.save({ touchId: update.enabled });
        else if (update.type === 'forget') store.save({ rules: rules.filter(rule => rule.id !== update.rule) });
        // The keys of a Mac belong to other apps, so there is nothing to create or delete.
        const state = await this.state();
        this.#deps.changed(state);
        return state;
    }

    requests(): SshApprovalRequest[] {
        return [...this.#waiting.values()].map(waiting => waiting.request);
    }

    answer(id: string, { allow, remember }: SshApprovalAnswer): void {
        const answered = this.#waiting.get(id);
        // Answered in another window, or too late.
        if (!answered) return;
        const { request, subject, chat } = answered;
        if (!request.remember.includes(remember)) throw new Error('This answer cannot be kept');
        if (remember === 'chat' && chat) {
            this.#chatRules = this.#chatRules.filter(rule => rule.chat !== chat || !sameSubject(rule.subject, subject));
            this.#chatRules.push({ chat, allow, subject });
        }
        if (remember === 'always') {
            const { store } = this.#deps;
            const others = store.value.rules.filter(rule => !sameSubject(rule.subject, subject));
            store.save({
                rules: [
                    ...others,
                    { id: randomUUID(), allow, subject, ...(request.known && request.host && { host: request.host }) },
                ],
            });
            void this.state().then(this.#deps.changed);
        }
        answered.settle(allow);
        // The same question from another client is answered by what was kept.
        for (const waiting of [...this.#waiting.values()]) {
            if (!waiting.request.verified) continue;
            const kept = this.#kept(waiting.subject, waiting.chat);
            if (kept !== undefined) waiting.settle(kept);
        }
    }

    /** Opens and closes channels to match the devices that are connected, and none while it is switched off. */
    sync(): void {
        if (this.#stopped) return;
        const { store, backends } = this.#deps;
        const wanted = new Map<string, DeviceChannelTarget>();
        for (const target of store.value.enabled ? backends.sshRelayTargets() : []) {
            if (target.connected.aborted) continue;
            const device = store.value.devices[target.daemonId];
            // Another account or machine under the same name: what was allowed was not for it.
            if (device && device.deviceKey !== target.deviceKey) this.#forgetDevice(target.daemonId);
            wanted.set(target.daemonId, target);
        }
        for (const [id, channel] of [...this.#channels])
            if (wanted.get(id)?.connected !== channel.target.connected) this.#close(channel);
        for (const [id, retry] of [...this.#retries])
            if (!wanted.has(id)) {
                clearTimeout(retry.timer);
                this.#retries.delete(id);
            }
        for (const [id, target] of wanted)
            if (!this.#channels.has(id) && !this.#retries.get(id)?.timer && !this.#refused.has(target.connected))
                void this.#open(target);
    }

    /** The user came to this Mac: a device that several share keys with asks here. */
    active(): void {
        for (const { relay } of this.#channels.values()) relay?.send({ type: 'active' });
    }

    stop(): void {
        this.#stopped = true;
        for (const channel of [...this.#channels.values()]) this.#close(channel);
        for (const { timer } of this.#retries.values()) clearTimeout(timer);
        this.#deps.keys.stop();
    }

    #forgetDevice(id: string): void {
        const { store } = this.#deps;
        const { [id]: _, ...devices } = store.value.devices;
        store.save({ devices, rules: store.value.rules.filter(rule => rule.subject.deviceId !== id) });
        this.#chatRules = this.#chatRules.filter(rule => rule.subject.deviceId !== id);
        void this.state().then(this.#deps.changed);
    }

    async #open(target: DeviceChannelTarget): Promise<void> {
        const id = target.daemonId;
        const channel: Channel = { target, abort: new AbortController(), clients: new Map() };
        this.#channels.set(id, channel);
        const openedAt = Date.now();
        try {
            const { relay, name = '' } = await this.#deps.backends.openSshRelay(
                id,
                {
                    onMessage: message => this.#receive(channel, message),
                    onClose: () => {
                        if (Date.now() - openedAt >= STABLE_MS) this.#retries.delete(id);
                        this.#lost(channel);
                    },
                },
                channel.abort.signal
            );
            if (channel.abort.signal.aborted) return relay.close();
            channel.relay = relay;
            const { store } = this.#deps;
            const device = { name: plain(name, 200) || id, deviceKey: target.deviceKey };
            const known = store.value.devices[id];
            if (known?.name !== device.name || known.deviceKey !== device.deviceKey)
                store.save({ devices: { ...store.value.devices, [id]: device } });
            if (this.#deps.focused()) relay.send({ type: 'active' });
        } catch (error) {
            if (error instanceof BrowserRouteError && error.reason === 'unsupported')
                this.#refused.add(target.connected);
            this.#lost(channel);
        }
    }

    #close(channel: Channel): void {
        if (this.#channels.get(channel.target.daemonId) === channel) this.#channels.delete(channel.target.daemonId);
        channel.abort.abort();
        channel.relay?.close();
        for (const client of channel.clients.values()) client.abort.abort();
        channel.clients.clear();
    }

    /** A channel that ended by itself is opened again after a pause, which grows. */
    #lost(channel: Channel): void {
        const { daemonId: id, connected } = channel.target;
        const ours = this.#channels.get(id) === channel;
        this.#close(channel);
        if (!ours || this.#stopped || connected.aborted || this.#refused.has(connected)) return;
        const attempt = this.#retries.get(id)?.attempt ?? 0;
        const timer = setTimeout(
            () => {
                this.#retries.set(id, { attempt: attempt + 1 });
                this.sync();
            },
            Math.min(RETRY_MAX_MS, (this.#deps.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(attempt, 5))
        );
        timer.unref?.();
        this.#retries.set(id, { attempt, timer });
    }

    #receive(channel: Channel, message: SshRelayDeviceMessage): void {
        const client = channel.clients.get(message.connection);
        if (message.type === 'open') {
            if (client || channel.clients.size >= MAX_SSH_RELAY_CONNECTIONS) return this.#lost(channel);
            channel.clients.set(message.connection, {
                about: message,
                bindings: new SshBindings(),
                refused: [],
                queue: Promise.resolve(),
                queued: 0,
                abort: new AbortController(),
            });
            return;
        }
        if (!client) return;
        if (message.type === 'close') {
            client.abort.abort();
            channel.clients.delete(message.connection);
            return;
        }
        if (client.queued >= MAX_QUEUED) return this.#lost(channel);
        client.queued++;
        // In order: a request to sign counts on the binding before it.
        client.queue = client.queue.then(async () => {
            client.queued--;
            if (client.abort.signal.aborted) return;
            const data = Uint8Array.from(Buffer.from(message.data, 'base64'));
            const reply = await this.#reply(channel, client, data).catch(() => SSH_AGENT_FAILURE);
            if (client.abort.signal.aborted) return;
            channel.relay?.send({
                type: 'reply',
                connection: message.connection,
                seq: message.seq,
                data: Buffer.from(reply).toString('base64'),
            });
        });
    }

    async #reply(channel: Channel, client: Client, message: Uint8Array): Promise<Uint8Array> {
        if (message[0] === SSH_AGENT.requestIdentities) {
            const keys = (await this.#listKeys()).filter(key => this.#isShared(key.fingerprint));
            return encodeSshAgentKeys(keys.map(key => ({ blob: key.blob, comment: key.name })));
        }
        if (message[0] === SSH_AGENT.extension) {
            return client.bindings.add(message) ? SSH_AGENT_SUCCESS : SSH_AGENT_FAILURE;
        }
        // Adding, removing and locking keys: a device has no say in those of this Mac.
        if (message[0] !== SSH_AGENT.signRequest) return SSH_AGENT_FAILURE;
        return (await this.#sign(channel, client, message)) ?? SSH_AGENT_FAILURE;
    }

    async #sign(channel: Channel, client: Client, message: Uint8Array): Promise<Uint8Array | undefined> {
        const { store, keys, serverName } = this.#deps;
        const signal = client.abort.signal;
        const asked = readSshSignRequest(message, client.bindings);
        if (!asked || client.bindings.forwarded) return undefined;
        const fingerprint = sshFingerprint(asked.key);
        const key = await this.#findKey(fingerprint);
        if (!key || !this.#isShared(fingerprint)) return undefined;

        const deviceId = channel.target.daemonId;
        const { origin, command, host: claimed } = client.about;
        const chat = origin.id && `${origin.kind}:${origin.id}`;
        const server = asked.kind === 'login' ? asked.host : undefined;
        const verified = asked.kind === 'signature' || asked.verified;
        const name = server && verified ? await serverName(server, claimed) : undefined;
        const host = name ?? (claimed && plain(claimed, 255));
        const subject: SshSubject = {
            deviceId,
            kind: asked.kind,
            key: fingerprint,
            ...(asked.kind === 'signature' && { namespace: asked.namespace }),
            ...(asked.kind === 'login' && { user: asked.user }),
            ...(server && { server: sshFingerprint(server) }),
        };
        const title = origin.title && plain(origin.title, 200);
        const request: SshApprovalRequest = {
            id: randomUUID(),
            deviceName: store.value.devices[deviceId]?.name ?? deviceId,
            origin: { kind: origin.kind, ...(title && { title }) },
            kind: asked.kind,
            ...(asked.kind === 'login' ? { user: plain(asked.user, 100) } : { namespace: plain(asked.namespace, 100) }),
            ...(host && asked.kind === 'login' && { host }),
            ...(server && { hostFingerprint: sshFingerprint(server) }),
            verified,
            known: name !== undefined,
            ...(command && { command: plain(command, 500) }),
            key: { name: key.name, source: key.source },
            remember: verified ? ['once', ...(chat ? (['chat'] as const) : []), 'always'] : ['once'],
            expiresAt: Date.now() + SSH_APPROVAL_TIMEOUT_MS,
        };

        // Only what the server itself proved can be answered by an earlier answer.
        const kept = verified ? this.#kept(subject, chat) : undefined;
        if (client.refused.some(refused => sameRequest(refused, subject))) return undefined;
        if (!(kept ?? (await this.#ask(request, subject, chat, signal)))) {
            client.refused.push(subject);
            return undefined;
        }
        if (store.value.touchId && !(await this.#confirm(request, deviceId))) return undefined;
        // The user may switch it off while a question is open, ours or the key's own.
        const isAllowed = () => !signal.aborted && this.#isShared(fingerprint) && store.value.enabled;
        if (!isAllowed()) return undefined;
        const signed = await keys.sign(
            key,
            message,
            client.bindings.messages,
            AbortSignal.any([signal, AbortSignal.timeout(SIGN_TIMEOUT_MS)])
        );
        return isAllowed() ? signed : undefined;
    }

    /** Touch ID, also for what an earlier answer allows. False when the user cancels it. */
    async #confirm(request: SshApprovalRequest, deviceId: string): Promise<boolean> {
        if (this.#isBusy(deviceId)) return false;
        const prompt = Symbol();
        this.#prompts.set(prompt, deviceId);
        try {
            await this.#deps.touchId.ask(request);
            return true;
        } catch {
            return false;
        } finally {
            this.#prompts.delete(prompt);
        }
    }

    #isBusy(deviceId: string): boolean {
        const devices = [
            ...[...this.#waiting.values()].map(({ subject }) => subject.deviceId),
            ...this.#prompts.values(),
        ];
        return devices.filter(id => id === deviceId).length >= MAX_WAITING;
    }

    #kept(subject: SshSubject, chat: string | undefined): boolean | undefined {
        const rules = [...this.#chatRules.filter(rule => rule.chat === chat), ...this.#deps.store.value.rules];
        const exact = rules.find(rule => sameSubject(rule.subject, subject));
        if (exact) return exact.allow;
        // A refusal is about the login, whichever key is tried for it. Consent is for the one key it was given for.
        return rules.some(rule => !rule.allow && sameRequest(rule.subject, subject)) ? false : undefined;
    }

    #ask(
        request: SshApprovalRequest,
        subject: SshSubject,
        chat: string | undefined,
        signal: AbortSignal
    ): Promise<boolean> {
        if (signal.aborted || this.#isBusy(subject.deviceId)) return Promise.resolve(false);
        return new Promise(resolve => {
            const settle = (allow: boolean) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', gone);
                if (!this.#waiting.delete(request.id)) return;
                this.#deps.requestsChanged(this.requests());
                resolve(allow);
            };
            const gone = () => settle(false);
            const timer = setTimeout(gone, request.expiresAt - Date.now());
            signal.addEventListener('abort', gone, { once: true });
            this.#waiting.set(request.id, { request, subject, chat, settle });
            this.#deps.requestsChanged(this.requests(), request);
        });
    }

    #refuse(which: (waiting: Waiting) => boolean): void {
        for (const waiting of [...this.#waiting.values()]) if (which(waiting)) waiting.settle(false);
    }

    #isShared(fingerprint: string): boolean {
        return !this.#deps.store.value.hiddenKeys.includes(fingerprint);
    }

    #listKeys(fresh = false): Promise<SshKey[]> {
        if (fresh || !this.#keys || Date.now() - this.#keys.at > KEYS_FRESH_MS)
            this.#keys = { at: Date.now(), list: this.#deps.keys.list().catch(() => []) };
        return this.#keys.list;
    }

    async #findKey(fingerprint: string): Promise<SshKey | undefined> {
        const find = (keys: SshKey[]) => keys.find(key => key.fingerprint === fingerprint);
        return find(await this.#listKeys()) ?? find(await this.#listKeys(true));
    }
}

/** Text of a device as one plain line: no control characters, and none that turn the reading direction around. */
function plain(text: string, max: number): string {
    return text
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
        .replace(/ {2,}/g, ' ')
        .trim()
        .slice(0, max);
}
