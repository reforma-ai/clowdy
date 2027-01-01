import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { parseEnrolledDaemonId } from '@clowdy/app/bridge/daemons';
import * as m from '@clowdy/i18n/messages';
import {
    derEcdsaToRawRS,
    encodeEcdsaP256PublicKeyBlob,
    encodeEcdsaP256Signature,
    encodeOpenSshPublicKey,
    encodeSshAgentKeys,
    encodeSshSignResponse,
    MAX_SSH_RELAY_ADVERTISED_KEYS,
    MAX_SSH_RELAY_CONNECTIONS,
    parseSshSessionBind,
    parseSshSignRequest,
    SSH_AGENT,
    SSH_AGENT_FAILURE,
    SSH_AGENT_SUCCESS,
    SSH_APPROVAL_TIMEOUT_MS,
    SSH_RELAY_ADVERTISE_REVISION,
    SSH_RELAY_VERSION,
    SshReader,
    type SshRelayDeviceMessage,
    sameSshKey,
    sshKeyType,
} from '@clowdy/protocol';

import { base64ToBytes, bytesToBase64 } from './base64';
import { ClowdyNative, type ClowdyNativePlugin, type NativeHardwareSshKey } from './clowdyNative';
import { type MobileBackendsBridge, mobileBackends, type SshRelay, type SshRelayTarget } from './mobileBackends';

import type {
    SshApprovalAnswer,
    SshApprovalRequest,
    SshKeysBridge,
    SshSharingState,
    SshSharingUpdate,
} from '@clowdy/app/bridge/sshKeys';

const SETTINGS_KEY = 'clowdy:mobile:ssh-keys';
/** Time for the biometric prompt, after the user has answered ours. The device waits no longer. */
const SIGN_TIMEOUT_MS = 45_000;
/** Questions and biometric prompts one device can have waiting. More are refused, so a device cannot bury the user in them. */
const MAX_WAITING = 8;
/** Messages of one client that wait for their turn. An SSH client sends the next one after the answer. */
const MAX_QUEUED = 32;
/** Sessions one client can bind, as in OpenSSH's own agent. */
const MAX_BINDINGS = 16;
/** Servers remembered by name. The oldest one makes room. */
const MAX_KNOWN_HOSTS = 1_000;
const MAX_KEY_NAME = 100;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** A channel that stayed open this long was a good one, and the next loss is tried again at once. */
const STABLE_MS = 5_000;
/** A biometric prompt and a brief interruption make iOS report the app inactive. This long after the last answer, an app that is still inactive was really left. */
const SETTLE_MS = 1_500;
/** The longest an open question or prompt keeps the channels of an inactive app. */
const MAX_INACTIVE_MS = 60_000;

const CURVES = {
    'ecdsa-sha2-nistp256': { namedCurve: 'P-256', hash: 'SHA-256', size: 32 },
    'ecdsa-sha2-nistp384': { namedCurve: 'P-384', hash: 'SHA-384', size: 48 },
    'ecdsa-sha2-nistp521': { namedCurve: 'P-521', hash: 'SHA-512', size: 66 },
} as const;
/** The old `ssh-rsa` signature is SHA-1, so it is not here. */
const RSA_HASHES = { 'rsa-sha2-256': 'SHA-256', 'rsa-sha2-512': 'SHA-512' } as const;

/** A copy WebCrypto takes: its own buffer, never a shared one. */
const owned = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => Uint8Array.from(bytes);
const base64url = (bytes: Uint8Array) =>
    bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

/** A positive SSH number without the zeros in front. */
function unpadded(bytes: Uint8Array): Uint8Array {
    const start = bytes.findIndex(byte => byte !== 0);
    return start < 0 ? new Uint8Array(0) : bytes.subarray(start);
}

const hasOwn = <T extends object>(object: T, key: PropertyKey): key is keyof T => Object.hasOwn(object, key);

/**
 * Whether `signature` over `data` was made by the holder of `blob`. False for what cannot be read, is signed with SHA-1, or is of a kind this system's WebCrypto does not know.
 * Certificates and hardware host keys are not read, and their servers stay unverified.
 */
export async function verifySshSignature(blob: Uint8Array, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
    try {
        const { subtle } = crypto;
        const key = new SshReader(blob);
        const type = key.text();
        const signed = new SshReader(signature);
        const algorithm = signed.text();
        const value = signed.string();
        if (signed.left !== 0) return false;

        if (type === 'ssh-ed25519') {
            const point = key.string();
            if (algorithm !== type || key.left !== 0) return false;
            const publicKey = await subtle.importKey('raw', owned(point), { name: 'Ed25519' }, false, ['verify']);
            return await subtle.verify({ name: 'Ed25519' }, publicKey, owned(value), owned(data));
        }

        if (type === 'ssh-rsa') {
            if (!hasOwn(RSA_HASHES, algorithm)) return false;
            const e = base64url(unpadded(key.string()));
            const n = base64url(unpadded(key.string()));
            if (key.left !== 0) return false;
            const name = 'RSASSA-PKCS1-v1_5';
            const publicKey = await subtle.importKey(
                'jwk',
                { kty: 'RSA', e, n },
                { name, hash: RSA_HASHES[algorithm] },
                false,
                ['verify']
            );
            return await subtle.verify({ name }, publicKey, owned(value), owned(data));
        }

        if (!hasOwn(CURVES, type) || algorithm !== type) return false;
        const { namedCurve, hash, size } = CURVES[type];
        if (key.text() !== type.slice('ecdsa-sha2-'.length)) return false;
        const point = key.string();
        if (key.left !== 0 || point[0] !== 4) return false;
        const numbers = new SshReader(value);
        const [r, s] = [unpadded(numbers.string()), unpadded(numbers.string())];
        if (numbers.left !== 0 || r.length > size || s.length > size) return false;
        const joined = new Uint8Array(size * 2);
        joined.set(r, size - r.length);
        joined.set(s, size * 2 - s.length);
        const publicKey = await subtle.importKey('raw', owned(point), { name: 'ECDSA', namedCurve }, false, ['verify']);
        return await subtle.verify({ name: 'ECDSA', hash }, publicKey, joined, owned(data));
    } catch {
        return false;
    }
}

export async function sshFingerprint(blob: Uint8Array): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', owned(blob)));
    return `SHA256:${bytesToBase64(digest).replace(/=+$/, '')}`;
}

/**
 * The servers a client of the agent says it talks to, each with the server's signature. A binding alone proves little: it counts together with the server's name inside the
 * signed data (`parseSshSignRequest`). One for each connection to the agent.
 */
export class MobileSshBindings {
    readonly #hosts = new Map<string, Uint8Array>();
    #forwarded = false;

    /** A client handed the agent on to another server: what comes after may be that server's, so nothing on this connection is signed. */
    get forwarded(): boolean {
        return this.#forwarded;
    }

    /** Takes an extension request in. True when it is a binding of this client's own, whose signature is the server's. */
    async add(message: Uint8Array): Promise<boolean> {
        const binding = parseSshSessionBind(message);
        if (!binding) return false;
        if (binding.forwarded) {
            this.#forwarded = true;
            return false;
        }
        const { host, session, signature } = binding;
        if (!(await verifySshSignature(host, session, signature))) return false;
        const id = bytesToBase64(session);
        const known = this.#hosts.get(id);
        if (known) return sameSshKey(known, host);
        if (this.#hosts.size >= MAX_BINDINGS) return false;
        this.#hosts.set(id, host);
        return true;
    }

    hostOf(session: Uint8Array): Uint8Array | undefined {
        return this.#hosts.get(bytesToBase64(session));
    }
}

/** What an answer is good for. Every field has to be the same for it to be used again. */
interface SshSubject {
    deviceId: string;
    kind: 'login' | 'signature';
    /** Fingerprint of the key that signs. */
    key: string;
    /** Fingerprint of the server's key, and the account on it. */
    server?: string;
    user?: string;
    /** What an SSH signature is for. */
    namespace?: string;
}

/** The same thing asked for, maybe with another key. */
const sameRequest = (a: SshSubject, b: SshSubject) =>
    (['deviceId', 'kind', 'server', 'user', 'namespace'] as const).every(field => a[field] === b[field]);
const sameSubject = (a: SshSubject, b: SshSubject) => a.key === b.key && sameRequest(a, b);

interface SavedRule {
    id: string;
    allow: boolean;
    subject: SshSubject;
}

interface Settings {
    /** This installation, at every device it lends keys to. */
    clientId: string;
    /** Whether the user's own devices may ask at all. */
    enabled: boolean;
    /** Fingerprints of the keys that no device sees. */
    hiddenKeys: string[];
    /** The devices that connected, each with the account and machine its answers are for. */
    devices: Record<string, { name: string; deviceKey: string }>;
    rules: SavedRule[];
    /** Names of servers the user let a login go to, by the fingerprint of the server's key. */
    knownHosts: Record<string, string>;
    /** Devices that remember our keys while we are away, and have to be told when sharing ends. */
    advertisedTo: string[];
}

const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';
const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isText) : []);

function readRule(value: unknown): SavedRule | undefined {
    const { id, allow, subject: saved } = record(value);
    const { deviceId, kind, key, ...rest } = record(saved);
    if (!isText(id) || typeof allow !== 'boolean' || !isText(deviceId) || !isText(key)) return undefined;
    if (kind !== 'login' && kind !== 'signature') return undefined;
    const subject: SshSubject = { deviceId, kind, key };
    for (const field of ['server', 'user', 'namespace'] as const) {
        const text = rest[field];
        if (text === undefined) continue;
        // Without the field, the rule would be good for more than it was given for.
        if (!isText(text)) return undefined;
        subject[field] = text;
    }
    return { id, allow, subject };
}

/** Settings that cannot be read share nothing. */
function readSettings(text: string | null): Settings {
    let saved: Record<string, unknown> = {};
    try {
        saved = record(JSON.parse(text ?? '{}'));
    } catch {
        // Not ours to guess at.
    }
    const { clientId, enabled, hiddenKeys, devices, rules, knownHosts, advertisedTo } = saved;
    return {
        clientId: isText(clientId) && /^[A-Za-z0-9_-]{1,100}$/.test(clientId) ? clientId : crypto.randomUUID(),
        enabled: enabled === true,
        hiddenKeys: texts(hiddenKeys),
        devices: Object.fromEntries(
            Object.entries(record(devices)).flatMap(([id, device]) => {
                const { name, deviceKey } = record(device);
                return isText(name) && isText(deviceKey) ? [[id, { name, deviceKey }]] : [];
            })
        ),
        rules: Array.isArray(rules) ? rules.flatMap(rule => readRule(rule) ?? []) : [],
        knownHosts: Object.fromEntries(
            Object.entries(record(knownHosts)).filter((entry): entry is [string, string] => isText(entry[1]))
        ),
        advertisedTo: texts(advertisedTo),
    };
}

/** Text of a device as one plain line: no control characters, and none that turn the reading direction around. */
function plain(text: string, max: number): string {
    return text
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
        .replace(/ {2,}/g, ' ')
        .trim()
        .slice(0, max);
}

function defaultKeyName(): string {
    if (Capacitor.getPlatform() === 'android') return 'Android';
    const isIPad =
        /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    return isIPad ? 'iPad' : 'iPhone';
}

/** What the biometric prompt says. A name only the device gave does not go there, where nothing says so. */
function promptText({ kind, known, host, hostFingerprint, user = '', namespace = '' }: SshApprovalRequest): string {
    if (kind === 'signature')
        return namespace === 'git' ? m.desktop_ssh_ask_git() : m.desktop_ssh_ask_sign({ namespace });
    const server = known ? host : hostFingerprint;
    return server ? m.desktop_ssh_ask_log_in({ host: server, user }) : m.desktop_ssh_ask_log_in_somewhere({ user });
}

interface SshKey {
    id: string;
    fingerprint: string;
    blob: Uint8Array;
    name: string;
    source: NativeHardwareSshKey['backing'];
    publicKey: string;
}

type OpenMessage = Extract<SshRelayDeviceMessage, { type: 'open' }>;

/** One `ssh` or `git` on a device. */
interface Client {
    about: OpenMessage;
    bindings: MobileSshBindings;
    /** What the user said no to. SSH asks for the next key of the same login, which would be the same question. */
    refused: SshSubject[];
    queue: Promise<void>;
    queued: number;
    abort: AbortController;
}

interface Channel {
    target: SshRelayTarget;
    abort: AbortController;
    clients: Map<string, Client>;
    openedAt: number;
    relay?: SshRelay;
}

interface Waiting {
    request: SshApprovalRequest;
    subject: SshSubject;
    chat: string | undefined;
    /** What the device calls the server, when the server proved its key. */
    claimed: string | undefined;
    settle: (allow: boolean) => void;
}

export interface MobileSshKeysOptions {
    native?: Pick<
        ClowdyNativePlugin,
        'sshKeyCapabilities' | 'sshKeyList' | 'sshKeyCreate' | 'sshKeyDelete' | 'sshKeySign'
    >;
    backends?: Pick<
        MobileBackendsBridge,
        'sshRelayTargets' | 'onSshRelayChange' | 'openSshRelay' | 'ensureMachine' | 'onBeforeSignOut'
    >;
    preferences?: Pick<typeof Preferences, 'get' | 'set'>;
    defaultName?: () => string;
    retryBaseMs?: number;
    settleMs?: number;
    maxInactiveMs?: number;
}

/**
 * Lends the SSH keys in this phone's secure hardware to the user's own devices, once that is switched on. A device sends what its programs ask an SSH agent; the answer is a
 * signature or a refusal. What the device says about a request is shown as its word. Which server a login is for is read from the request itself. The channels are open only while
 * the app is: a device that needs a signature then sees at once that the phone is away, and calls it back with a push.
 */
export class MobileSshKeySharing {
    readonly bridge: SshKeysBridge;
    readonly #native: NonNullable<MobileSshKeysOptions['native']>;
    readonly #backends: NonNullable<MobileSshKeysOptions['backends']>;
    readonly #preferences: NonNullable<MobileSshKeysOptions['preferences']>;
    readonly #options: MobileSshKeysOptions;
    readonly #stateListeners = new Set<(state: SshSharingState) => void>();
    readonly #requestListeners = new Set<(requests: SshApprovalRequest[]) => void>();
    readonly #channels = new Map<string, Channel>();
    readonly #retries = new Map<string, { attempt: number; timer?: ReturnType<typeof setTimeout> }>();
    readonly #waiting = new Map<string, Waiting>();
    /** The device of each biometric prompt, open or in line. */
    readonly #prompts = new Map<symbol, string>();
    /** Machines a push asked for that are being connected. */
    readonly #reaching = new Set<string>();
    /** Answers kept for one chat or terminal, until the app quits. */
    #chatRules: { chat: string; allow: boolean; subject: SshSubject }[] = [];
    #settings: Settings | undefined;
    #loading: Promise<Settings> | undefined;
    #saving: Promise<void> = Promise.resolve();
    #updating: Promise<unknown> = Promise.resolve();
    #signing: Promise<unknown> = Promise.resolve();
    /** What the phone listed last. Nothing until it could. */
    #keys: SshKey[] | undefined;
    #ready = '';
    #active = true;
    #started = false;
    #settleTimer: ReturnType<typeof setTimeout> | undefined;
    #inactiveTimer: ReturnType<typeof setTimeout> | undefined;
    #isPushActive: (daemonId: string) => boolean | undefined = () => false;

    constructor(options: MobileSshKeysOptions = {}) {
        this.#options = options;
        this.#native = options.native ?? ClowdyNative;
        this.#backends = options.backends ?? mobileBackends;
        this.#preferences = options.preferences ?? Preferences;
        this.bridge = {
            state: () => this.#state(),
            update: update => {
                // One at a time: a new key takes its name from those there are.
                const result = this.#updating.then(() => this.#update(update));
                this.#updating = result.catch(() => undefined);
                return result;
            },
            onChanged: listener => {
                this.#stateListeners.add(listener);
                return () => void this.#stateListeners.delete(listener);
            },
            requests: async () => this.#requests(),
            onRequests: listener => {
                this.#requestListeners.add(listener);
                return () => void this.#requestListeners.delete(listener);
            },
            answer: async (id, answer) => this.#answer(id, answer),
        };
    }

    /** `isPushActive` tells whether a push of the device reaches this phone, or nothing while that is not known yet. */
    start({ isPushActive }: { isPushActive?: (daemonId: string) => boolean | undefined } = {}): () => void {
        this.#started = true;
        if (isPushActive) this.#isPushActive = isPushActive;
        const stops = [
            this.#backends.onSshRelayChange(() => this.#sync()),
            this.#backends.onBeforeSignOut(connectionId => this.#leave(connectionId)),
        ];
        void this.#load().then(
            () => this.#sync(),
            () => undefined
        );
        return () => {
            this.#started = false;
            for (const stop of stops) stop();
            this.#suspend();
        };
    }

    /** The app came to the screen or left it. */
    setActive(active: boolean): void {
        this.#active = active;
        if (active) {
            this.#clearSuspend();
            this.#resume();
        } else if (!this.#isAsking()) this.#suspend();
        // The prompt itself, or a glance at another app, covers this one. The answer still has to go out.
        else this.#inactiveTimer ??= setTimeout(() => this.#suspend(), this.#options.maxInactiveMs ?? MAX_INACTIVE_MS);
    }

    /** Pushes of some device began or ceased to reach this phone. */
    pushChanged(): void {
        if (this.#settings) this.#advertiseAll();
    }

    #isAsking(): boolean {
        return this.#waiting.size > 0 || this.#prompts.size > 0;
    }

    #clearSuspend(): void {
        clearTimeout(this.#settleTimer);
        clearTimeout(this.#inactiveTimer);
        this.#inactiveTimer = undefined;
    }

    /** After an answer: lets go of an app that was left meanwhile. */
    #settle(): void {
        if (this.#active || this.#isAsking()) return;
        clearTimeout(this.#settleTimer);
        this.#settleTimer = setTimeout(() => {
            if (!this.#active && !this.#isAsking()) this.#suspend();
        }, this.#options.settleMs ?? SETTLE_MS);
    }

    /** Connects now, without waiting for the next try. With a machine, which a push named, that one is connected first. */
    wake(machineId?: string): void {
        // A tap opens the app, and can be told before that is.
        if (machineId) {
            this.#active = true;
            this.#clearSuspend();
        }
        if (!this.#active) return;
        this.#resume();
        if (machineId) void this.#reach(machineId).catch(() => undefined);
    }

    #resume(): void {
        this.#clearRetries();
        if (this.#settings) this.#sync();
        // The settings could not be read before.
        else if (this.#started)
            void this.#load().then(
                () => this.#sync(),
                () => undefined
            );
    }

    /** Lets every device see that the phone is away. What was advertised stays, so that they call it. */
    #suspend(): void {
        this.#clearSuspend();
        this.#clearRetries();
        for (const channel of [...this.#channels.values()]) this.#close(channel);
    }

    #clearRetries(): void {
        for (const { timer } of this.#retries.values()) clearTimeout(timer);
        this.#retries.clear();
    }

    async #reach(machineId: string): Promise<void> {
        await this.#load();
        if (this.#reaching.has(machineId)) return;
        this.#reaching.add(machineId);
        try {
            const until = Date.now() + SSH_APPROVAL_TIMEOUT_MS;
            const isWanted = () => this.#started && this.#active && this.#settings?.enabled && Date.now() < until;
            let pause = this.#options.retryBaseMs ?? RETRY_BASE_MS;
            while (isWanted()) {
                const isConnected = this.#backends.sshRelayTargets().some(target => target.machineId === machineId);
                if (isConnected || (await this.#backends.ensureMachine(machineId).catch(() => false))) break;
                await new Promise(resolve => setTimeout(resolve, pause));
                pause = Math.min(RETRY_MAX_MS, pause * 2);
            }
        } finally {
            this.#reaching.delete(machineId);
        }
        this.#sync();
    }

    // --- Settings ---

    #load(): Promise<Settings> {
        this.#loading ??= this.#preferences.get({ key: SETTINGS_KEY }).then(
            ({ value }) => {
                this.#settings = readSettings(value);
                // The identity is kept from the first launch on.
                if (!value) void this.#save({}).catch(() => undefined);
                return this.#settings;
            },
            error => {
                this.#loading = undefined;
                throw error;
            }
        );
        return this.#loading;
    }

    /** Takes effect at once. The promise is for the copy that outlives the app. */
    #save(change: Partial<Settings>): Promise<void> {
        if (!this.#settings) return Promise.reject(new Error('The SSH key settings are not read yet'));
        this.#settings = { ...this.#settings, ...change };
        const value = JSON.stringify(this.#settings);
        this.#saving = this.#saving
            .catch(() => undefined)
            .then(() => this.#preferences.set({ key: SETTINGS_KEY, value }));
        return this.#saving;
    }

    #keep(change: Partial<Settings>): void {
        void this.#save(change).catch(() => undefined);
    }

    async #state(): Promise<SshSharingState> {
        await this.#load();
        const [capabilities] = await Promise.all([
            this.#native.sshKeyCapabilities().catch(() => ({
                supported: false,
                biometric: 'none' as const,
                hardwareBacked: false,
            })),
            this.#listKeys(),
        ]);
        const { enabled, devices, hiddenKeys, rules, knownHosts } = this.#settings!;
        const { supported, biometric, hardwareBacked } = capabilities;
        return {
            // Without a screen lock the keys can still be seen and deleted, and creating one says what is missing.
            supported: supported || hardwareBacked,
            enabled,
            readyDevices: this.#backends.sshRelayTargets().map(target => target.daemonId),
            keys: (this.#keys ?? []).map(({ fingerprint, name, source, blob, publicKey }) => ({
                fingerprint,
                name,
                type: sshKeyType(blob),
                source,
                shared: !hiddenKeys.includes(fingerprint),
                publicKey,
            })),
            rules: rules.map(({ id, allow, subject: { kind, deviceId, server, user } }) => ({
                id,
                allow,
                kind,
                deviceId,
                deviceName: devices[deviceId]?.name ?? '',
                ...(kind === 'login' && { host: (server && knownHosts[server]) ?? server, user }),
            })),
            touchId: true,
            touchIdAvailable: supported && biometric !== 'none',
            deviceKind: 'phone',
            canManageKeys: true,
            biometricLabel: biometric === 'none' ? 'biometrics' : biometric,
            biometricAlwaysRequired: true,
        };
    }

    async #emit(): Promise<void> {
        const state = await this.#state().catch(() => undefined);
        if (state) for (const listener of this.#stateListeners) listener(state);
    }

    async #update(update: SshSharingUpdate): Promise<SshSharingState> {
        const { hiddenKeys, rules } = await this.#load();
        let saved: Promise<void> | undefined;
        if (update.type === 'enabled') {
            saved = this.#save({ enabled: update.enabled });
            if (!update.enabled) for (const channel of [...this.#channels.values()]) this.#withdraw(channel);
            this.#sync();
        } else if (update.type === 'key') {
            const others = hiddenKeys.filter(key => key !== update.fingerprint);
            saved = this.#save({ hiddenKeys: update.shared ? others : [...others, update.fingerprint] });
            // A request already on the screen is for a key the user has just taken back.
            if (!update.shared) this.#refuse(waiting => waiting.subject.key === update.fingerprint);
            this.#advertiseAll();
        } else if (update.type === 'forget')
            saved = this.#save({ rules: rules.filter(({ id }) => id !== update.rule) });
        else if (update.type === 'createKey') await this.#createKey(update.name);
        else if (update.type === 'deleteKey') await this.#deleteKey(update.fingerprint);
        // Biometrics are the hardware's own rule, so there is nothing to switch.
        await this.#emit();
        await saved;
        return this.#state();
    }

    // --- Keys ---

    /** Reads the keys again. A list that cannot be read leaves the last one: none at all would take them back from every device. */
    async #listKeys(): Promise<boolean> {
        try {
            const { keys } = await this.#native.sshKeyList();
            const read = await Promise.all(keys.map(key => readKey(key).catch(() => undefined)));
            this.#keys = read.filter(key => key !== undefined);
            return true;
        } catch {
            return false;
        }
    }

    async #createKey(name?: string): Promise<void> {
        if (!(await this.#listKeys())) throw new Error("Couldn't read the SSH keys");
        const taken = new Set(this.#keys?.map(key => key.name));
        let free = name && plain(name, MAX_KEY_NAME);
        if (!free) {
            const base = (this.#options.defaultName ?? defaultKeyName)();
            free = base;
            for (let count = 2; taken.has(free); count++) free = `${base} ${count}`;
        }
        await this.#native.sshKeyCreate({ name: free });
        await this.#listKeys();
        this.#advertiseAll();
    }

    async #deleteKey(fingerprint: string): Promise<void> {
        const find = () => this.#keys?.find(key => key.fingerprint === fingerprint);
        if (!find()) await this.#listKeys();
        const key = find();
        if (!key) return;
        this.#refuse(waiting => waiting.subject.key === fingerprint);
        await this.#native.sshKeyDelete({ id: key.id });
        this.#keys = this.#keys?.filter(({ id }) => id !== key.id);
        this.#refuse(waiting => waiting.subject.key === fingerprint);
        this.#chatRules = this.#chatRules.filter(({ subject }) => subject.key !== fingerprint);
        this.#advertiseAll();
        const { hiddenKeys, rules } = this.#settings!;
        await this.#save({
            hiddenKeys: hiddenKeys.filter(hidden => hidden !== fingerprint),
            rules: rules.filter(({ subject }) => subject.key !== fingerprint),
        });
    }

    #sharedKeys(): SshKey[] {
        const { enabled, hiddenKeys } = this.#settings!;
        return enabled ? (this.#keys ?? []).filter(({ fingerprint }) => !hiddenKeys.includes(fingerprint)) : [];
    }

    #sharedKey(fingerprint: string): SshKey | undefined {
        return this.#sharedKeys().find(key => key.fingerprint === fingerprint);
    }

    // --- Channels ---

    /** Opens and closes channels to match the devices that are connected. */
    #sync(): void {
        if (!this.#settings || !this.#started) return;
        const targets = this.#backends.sshRelayTargets().filter(({ connected }) => !connected.aborted);
        const ready = targets.map(({ daemonId }) => daemonId).join();
        if (ready !== this.#ready) {
            this.#ready = ready;
            void this.#emit();
        }
        if (!this.#active) return;
        const wanted = new Map<string, SshRelayTarget>();
        for (const target of targets) {
            const device = this.#settings.devices[target.daemonId];
            // Another account or machine under the same name: what was allowed was not for it.
            if (device && device.deviceKey !== target.deviceKey) this.#forgetDevice(target.daemonId);
            // With sharing off, a device that still remembers our keys is told once.
            if (this.#settings.enabled || this.#settings.advertisedTo.includes(target.daemonId))
                wanted.set(target.daemonId, target);
        }
        for (const [id, channel] of [...this.#channels]) {
            const target = wanted.get(id);
            if (target?.connected !== channel.target.connected) this.#close(channel);
            else if (channel.relay) this.#keepDevice(target);
        }
        for (const [id, retry] of [...this.#retries])
            if (!wanted.has(id)) {
                clearTimeout(retry.timer);
                this.#retries.delete(id);
            }
        for (const [id, target] of wanted)
            if (!this.#channels.has(id) && !this.#retries.get(id)?.timer) void this.#open(target);
    }

    #forgetDevice(id: string): void {
        const { [id]: _, ...devices } = this.#settings!.devices;
        this.#keep({ devices, rules: this.#settings!.rules.filter(rule => rule.subject.deviceId !== id) });
        this.#chatRules = this.#chatRules.filter(rule => rule.subject.deviceId !== id);
        void this.#emit();
    }

    #keepDevice({ daemonId, deviceKey, name, machineId }: SshRelayTarget): void {
        const { devices } = this.#settings!;
        const known = devices[daemonId];
        const device = { name: (name && plain(name, 200)) || known?.name || machineId, deviceKey };
        if (known?.name === device.name && known.deviceKey === deviceKey) return;
        this.#keep({ devices: { ...devices, [daemonId]: device } });
        if (this.#settings!.rules.some(({ subject }) => subject.deviceId === daemonId)) void this.#emit();
    }

    async #open(target: SshRelayTarget): Promise<void> {
        const channel: Channel = { target, abort: new AbortController(), clients: new Map(), openedAt: Date.now() };
        this.#channels.set(target.daemonId, channel);
        try {
            if (!this.#keys) await this.#listKeys();
            if (channel.abort.signal.aborted) return;
            await this.#backends.openSshRelay(
                target.daemonId,
                {
                    onOpen: relay => this.#opened(channel, relay),
                    onMessage: message => this.#receive(channel, message),
                    onClose: () => {
                        if (Date.now() - channel.openedAt >= STABLE_MS) this.#retries.delete(target.daemonId);
                        this.#lost(channel);
                    },
                },
                channel.abort.signal
            );
        } catch {
            this.#lost(channel);
        }
    }

    #opened(channel: Channel, relay: SshRelay): void {
        if (channel.abort.signal.aborted) return relay.close();
        channel.relay = relay;
        channel.openedAt = Date.now();
        this.#keepDevice(channel.target);
        const { clientId, enabled } = this.#settings!;
        if (canAdvertise(channel)) {
            relay.send({ type: 'hello', version: SSH_RELAY_VERSION, clientId });
            if (!enabled) return this.#withdraw(channel);
            this.#advertise(channel);
        } else {
            // An older device closes the channel on anything else.
            relay.send({ type: 'hello', version: SSH_RELAY_VERSION });
            relay.send({ type: 'active' });
        }
    }

    #advertiseAll(): void {
        for (const channel of this.#channels.values()) this.#advertise(channel);
    }

    /** Tells a device which keys it can offer, also while the phone is away. */
    #advertise(channel: Channel): void {
        // Keys that could not be read are not gone.
        if (!canAdvertise(channel) || !this.#keys) return;
        const keys = this.#sharedKeys().slice(0, MAX_SSH_RELAY_ADVERTISED_KEYS);
        this.#sendKeys(channel, keys);
    }

    /** Takes all keys back and lets go of the device. */
    #withdraw(channel: Channel): void {
        if (canAdvertise(channel)) this.#sendKeys(channel, []);
        this.#close(channel);
    }

    #sendKeys({ relay, target: { daemonId } }: Channel, keys: SshKey[]): void {
        if (!relay) return;
        const { clientId, advertisedTo } = this.#settings!;
        const isKept = advertisedTo.includes(daemonId);
        // Until the backend has answered, what the device was told last stays true.
        const wakeable = this.#isPushActive(daemonId) ?? isKept;
        relay.send({
            type: 'advertise',
            clientId,
            keys: keys.map(({ blob, name }) => ({ blob: bytesToBase64(blob), comment: name })),
            wakeable,
        });
        // Keys of a phone that cannot be called are forgotten by the device as the channel closes.
        const keeps = wakeable && keys.length > 0;
        if (isKept === keeps) return;
        const others = advertisedTo.filter(id => id !== daemonId);
        this.#keep({ advertisedTo: keeps ? [...others, daemonId] : others });
    }

    /** After a sign-out no push comes from there, so its devices would wait for nobody. */
    #leave(connectionId: string): void {
        for (const channel of this.#channels.values())
            if (canAdvertise(channel) && parseEnrolledDaemonId(channel.target.daemonId)?.connectionId === connectionId)
                this.#sendKeys(channel, []);
    }

    #close(channel: Channel): void {
        const { daemonId } = channel.target;
        if (this.#channels.get(daemonId) === channel) this.#channels.delete(daemonId);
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
        if (!ours || !this.#started || !this.#active || connected.aborted) return;
        const attempt = this.#retries.get(id)?.attempt ?? 0;
        const timer = setTimeout(
            () => {
                this.#retries.set(id, { attempt: attempt + 1 });
                this.#sync();
            },
            Math.min(RETRY_MAX_MS, (this.#options.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(attempt, 5))
        );
        this.#retries.set(id, { attempt, timer });
    }

    // --- Requests ---

    #receive(channel: Channel, message: SshRelayDeviceMessage): void {
        const client = channel.clients.get(message.connection);
        if (message.type === 'open') {
            if (client || channel.clients.size >= MAX_SSH_RELAY_CONNECTIONS) return this.#lost(channel);
            channel.clients.set(message.connection, {
                about: message,
                bindings: new MobileSshBindings(),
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
            const reply = await this.#reply(channel, client, base64ToBytes(message.data)).catch(
                () => SSH_AGENT_FAILURE
            );
            if (client.abort.signal.aborted) return;
            channel.relay?.send({
                type: 'reply',
                connection: message.connection,
                seq: message.seq,
                data: bytesToBase64(reply),
            });
        });
    }

    async #reply(channel: Channel, client: Client, message: Uint8Array): Promise<Uint8Array> {
        if (message[0] === SSH_AGENT.requestIdentities) {
            if (!this.#keys) await this.#listKeys();
            return encodeSshAgentKeys(this.#sharedKeys().map(({ blob, name }) => ({ blob, comment: name })));
        }
        if (message[0] === SSH_AGENT.extension)
            return (await client.bindings.add(message)) ? SSH_AGENT_SUCCESS : SSH_AGENT_FAILURE;
        // Adding, removing and locking keys: a device has no say in those of this phone.
        if (message[0] !== SSH_AGENT.signRequest) return SSH_AGENT_FAILURE;
        return (await this.#sign(channel, client, message)) ?? SSH_AGENT_FAILURE;
    }

    async #sign(channel: Channel, client: Client, message: Uint8Array): Promise<Uint8Array | undefined> {
        const { signal } = client.abort;
        const deadline = Date.now() + SSH_APPROVAL_TIMEOUT_MS + SIGN_TIMEOUT_MS;
        const asked = parseSshSignRequest(message, session => client.bindings.hostOf(session));
        if (!asked || client.bindings.forwarded) return undefined;
        const fingerprint = await sshFingerprint(asked.key);
        if (!this.#sharedKey(fingerprint)) await this.#listKeys();
        const key = this.#sharedKey(fingerprint);
        if (!key) return undefined;

        const deviceId = channel.target.daemonId;
        const { origin, command, host } = client.about;
        const chat = origin.id && `${origin.kind}:${origin.id}`;
        const server = asked.kind === 'login' && asked.host ? await sshFingerprint(asked.host) : undefined;
        const verified = asked.kind === 'signature' || asked.verified;
        const claimed = host ? plain(host, 255) || undefined : undefined;
        const { knownHosts, devices } = this.#settings!;
        const name = server && verified ? knownHosts[server] : undefined;
        const shownHost = name ?? claimed;
        const subject: SshSubject = {
            deviceId,
            kind: asked.kind,
            key: fingerprint,
            ...(asked.kind === 'signature' && { namespace: asked.namespace }),
            ...(asked.kind === 'login' && { user: asked.user }),
            ...(server && { server }),
        };
        // Face ID signs at a glance and shows no text, so each request has to be seen in the app first.
        const isSilent = (await this.#native.sshKeyCapabilities()).biometric === 'faceId';
        const title = origin.title && plain(origin.title, 200);
        const request: SshApprovalRequest = {
            id: crypto.randomUUID(),
            deviceName: devices[deviceId]?.name ?? deviceId,
            origin: { kind: origin.kind, ...(title && { title }) },
            kind: asked.kind,
            ...(asked.kind === 'login' ? { user: plain(asked.user, 100) } : { namespace: plain(asked.namespace, 100) }),
            ...(shownHost && asked.kind === 'login' && { host: shownHost }),
            ...(server && { hostFingerprint: server }),
            verified,
            known: name !== undefined,
            ...(command && { command: plain(command, 500) }),
            key: { name: key.name, source: key.source },
            remember: verified && !isSilent ? ['once', ...(chat ? (['chat'] as const) : []), 'always'] : ['once'],
            expiresAt: Date.now() + SSH_APPROVAL_TIMEOUT_MS,
        };

        // Only what the server itself proved can be answered by an earlier answer.
        const kept = this.#keptFor(request, subject, chat);
        if (client.refused.some(refused => sameRequest(refused, subject))) return undefined;
        const ask = () =>
            this.#ask({ request, subject, chat, claimed: server && verified ? claimed : undefined }, signal);
        if (!(kept ?? (await ask()))) {
            client.refused.push(subject);
            return undefined;
        }

        // The user may take it back while a prompt is open or in line.
        const isAllowed = () => !signal.aborted && Date.now() < deadline && this.#sharedKey(fingerprint) !== undefined;
        const parts = new SshReader(message.subarray(1));
        parts.string();
        const dataBase64 = bytesToBase64(parts.string());
        const der = await this.#prompt(deviceId, async () =>
            isAllowed() ? this.#native.sshKeySign({ id: key.id, dataBase64, prompt: promptText(request) }) : undefined
        );
        if (!der || !isAllowed()) return undefined;
        const { r, s } = derEcdsaToRawRS(base64ToBytes(der.signatureDerBase64));
        return encodeSshSignResponse(encodeEcdsaP256Signature(r, s));
    }

    /** One biometric prompt at a time: Android refuses a second one. Nothing when the user cancels it or the app is away. */
    async #prompt<T>(deviceId: string, sign: () => Promise<T>): Promise<T | undefined> {
        if (this.#isBusy(deviceId)) return undefined;
        const prompt = Symbol();
        this.#prompts.set(prompt, deviceId);
        const signed = this.#signing.then(sign).catch(() => undefined);
        this.#signing = signed;
        try {
            return await signed;
        } finally {
            this.#prompts.delete(prompt);
            this.#settle();
        }
    }

    #isBusy(deviceId: string): boolean {
        const devices = [
            ...[...this.#waiting.values()].map(({ subject }) => subject.deviceId),
            ...this.#prompts.values(),
        ];
        return devices.filter(id => id === deviceId).length >= MAX_WAITING;
    }

    /** The earlier answer this request may be given: a refusal for any proven one, consent only where it could be kept. */
    #keptFor(
        { verified, remember }: SshApprovalRequest,
        subject: SshSubject,
        chat: string | undefined
    ): boolean | undefined {
        const kept = verified ? this.#kept(subject, chat) : undefined;
        return kept && !remember.includes('always') ? undefined : kept;
    }

    #kept(subject: SshSubject, chat: string | undefined): boolean | undefined {
        const rules = [...this.#chatRules.filter(rule => rule.chat === chat), ...this.#settings!.rules];
        const exact = rules.find(rule => sameSubject(rule.subject, subject));
        if (exact) return exact.allow;
        // A refusal is about the login, whichever key is tried for it. Consent is for the one key it was given for.
        return rules.some(rule => !rule.allow && sameRequest(rule.subject, subject)) ? false : undefined;
    }

    #ask(question: Omit<Waiting, 'settle'>, signal: AbortSignal): Promise<boolean> {
        const { request, subject } = question;
        if (signal.aborted || this.#isBusy(subject.deviceId)) return Promise.resolve(false);
        return new Promise(resolve => {
            const settle = (allow: boolean) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', gone);
                if (!this.#waiting.delete(request.id)) return;
                this.#emitRequests();
                this.#settle();
                resolve(allow);
            };
            const gone = () => settle(false);
            const timer = setTimeout(gone, request.expiresAt - Date.now());
            signal.addEventListener('abort', gone, { once: true });
            this.#waiting.set(request.id, { ...question, settle });
            this.#emitRequests();
        });
    }

    #requests(): SshApprovalRequest[] {
        return [...this.#waiting.values()].map(({ request }) => request);
    }

    #emitRequests(): void {
        for (const listener of this.#requestListeners) listener(this.#requests());
    }

    #refuse(which: (waiting: Waiting) => boolean): void {
        for (const waiting of [...this.#waiting.values()]) if (which(waiting)) waiting.settle(false);
    }

    #answer(id: string, { allow, remember }: SshApprovalAnswer): void {
        const answered = this.#waiting.get(id);
        // Too late.
        if (!answered) return;
        const { request, subject, chat, claimed } = answered;
        if (!request.remember.includes(remember)) throw new Error('This answer cannot be kept');
        if (remember === 'chat' && chat) {
            this.#chatRules = this.#chatRules.filter(rule => rule.chat !== chat || !sameSubject(rule.subject, subject));
            this.#chatRules.push({ chat, allow, subject });
        }
        if (allow && claimed && subject.server) this.#rememberHost(subject.server, claimed);
        if (remember === 'always') {
            const others = this.#settings!.rules.filter(rule => !sameSubject(rule.subject, subject));
            this.#keep({ rules: [...others, { id: crypto.randomUUID(), allow, subject }] });
            void this.#emit();
        }
        answered.settle(allow);
        // The same question from another client is answered by what was kept.
        for (const waiting of [...this.#waiting.values()]) {
            const kept = this.#keptFor(waiting.request, waiting.subject, waiting.chat);
            if (kept !== undefined) waiting.settle(kept);
        }
    }

    /** The first name the user let a login go to is the one the server keeps: a device cannot rename it later. */
    #rememberHost(server: string, name: string): void {
        const { knownHosts } = this.#settings!;
        if (knownHosts[server]) return;
        const entries = [...Object.entries(knownHosts), [server, name]].slice(-MAX_KNOWN_HOSTS);
        this.#keep({ knownHosts: Object.fromEntries(entries) });
    }
}

const canAdvertise = ({ target }: Channel) => target.revision >= SSH_RELAY_ADVERTISE_REVISION;

async function readKey({ id, name, publicKeyPointBase64, backing }: NativeHardwareSshKey): Promise<SshKey> {
    const blob = encodeEcdsaP256PublicKeyBlob(base64ToBytes(publicKeyPointBase64));
    return {
        id,
        name,
        blob,
        source: backing,
        fingerprint: await sshFingerprint(blob),
        publicKey: encodeOpenSshPublicKey(blob, name),
    };
}

export const mobileSshKeys = new MobileSshKeySharing();
