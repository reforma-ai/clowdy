import { createHash, randomUUID } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    decodeSshAgentKeys,
    encodeSshAgentKeys,
    MAX_SSH_RELAY_ADVERTISED_KEYS,
    MAX_SSH_RELAY_CONNECTIONS,
    MAX_SSH_RELAY_DESKTOPS,
    parseSshSessionBind,
    SSH_AGENT,
    SSH_AGENT_FAILURE,
    SSH_AGENT_SUCCESS,
    SSH_APPROVAL_TIMEOUT_MS,
    SSH_SESSION_BIND,
    SshAgentFrames,
    type SshAgentKey,
    SshReader,
    type SshRelayAdvertisedKey,
    type SshRelayOrigin,
    sameSshKey,
    sshAgentFrame,
    sshRelayAdvertisedKeySchema,
} from '@clowdy/protocol';
import { z } from 'zod';

import { type SshCommand, sshCommandOf } from './command';

import type { SshDesktop, SshDesktopBinder } from './channel';

/** The longest path a Unix socket can have, one less on macOS than on Linux. */
const MAX_SOCKET_PATH = 100;
/** Sockets kept open. The oldest idle one goes when there are more; its chat gets the same path again at its next turn. */
const MAX_SOCKETS = 256;
const LIST_TIMEOUT_MS = 5_000;
/** Past the desktop's own limit, so its answer is the one that counts, plus the time a person needs at the key's own prompt. */
const SIGN_TIMEOUT_MS = SSH_APPROVAL_TIMEOUT_MS + 45_000;
/** Clients whose keys are remembered while they are away. The one not seen for the longest time makes room. */
const MAX_ADVERTISED_CLIENTS = 16;
/** A program that asks again and again wakes a phone once in this time. */
const WAKE_INTERVAL_MS = 15_000;
/** A client not seen for this long is forgotten: its app may be gone. */
const ADVERTISED_TTL_MS = 14 * 24 * 60 * 60_000;
/** Wakes in a row that nobody answered before a client is forgotten. */
const MAX_MISSED_WAKES = 3;
/** Sessions one program can bind, as in OpenSSH's own agent. */
const MAX_BINDINGS = 16;

/** What a client that is away is woken for. */
export interface SshWake {
    clientId: string;
    origin: SshRelayOrigin;
    command?: string;
    host?: string;
}

export interface SshAgentsOptions {
    /** Where the sockets are made. */
    directory: string;
    /** The agent the device already has, whose keys come first. */
    local?: () => string | undefined | Promise<string | undefined>;
    /** The title of a chat, read when it asks. */
    chatTitle?: (chatId: string) => string | undefined;
    commandOf?: (socket: string) => Promise<SshCommand | undefined>;
    /** Where the public keys of clients that can be woken are kept. Without it they are forgotten with the daemon. */
    advertisedFile?: string;
    /** Calls a client that is away back to sign. */
    onWake?: (wake: SshWake) => void;
    wakeIntervalMs?: number;
    advertisedTtlMs?: number;
    listTimeoutMs?: number;
    signTimeoutMs?: number;
}

/** A client that lends its keys: a desktop or a phone. */
interface Desktop {
    channel: SshDesktop;
    activeAt: number;
    /** Messages it sent so far: one that sends none while it is asked is dead. */
    heard: number;
    clientId?: string;
    /** What it listed or advertised last; nothing while it has done neither. */
    keys?: SshAgentKey[];
    pending: Map<string, (reply: Uint8Array | undefined) => void>;
}

interface Endpoint {
    server: Server;
    path: string;
    clients: Set<Socket>;
}

/**
 * The stand-in SSH agents of this device. A chat, a terminal and the daemon's own git writes each have a socket that speaks the ssh-agent protocol and holds no key: a
 * request goes to the agent the device already has when that has the key, else to the desktop or phone that lends it, which asks its user. A phone that is away is woken first.
 * With none of them, it is an agent with no keys. A socket of its own says where a request comes from; it separates nothing, as programs of this account can open any of them.
 */
export class SshAgents {
    readonly #options: SshAgentsOptions;
    readonly #endpoints = new Map<string, Endpoint>();
    readonly #signers: Signers;
    #directory: string | undefined;
    #clients = 0;
    #stopped = false;

    constructor(options: SshAgentsOptions) {
        this.#options = options;
        this.#signers = new Signers(options);
    }

    /** The socket for what starts next at `origin`; nothing when it cannot be made, and the program then has the agent it would have had. */
    socketFor(origin: SshRelayOrigin): string | undefined {
        if (this.#stopped) return undefined;
        const key = `${origin.kind}:${origin.id ?? ''}`;
        const existing = this.#endpoints.get(key);
        if (existing) {
            this.#endpoints.delete(key);
            this.#endpoints.set(key, existing);
            return existing.path;
        }
        try {
            const name = createHash('sha256').update(key).digest('hex').slice(0, 16);
            const path = join(this.#folder(), `${name}.sock`);
            rmSync(path, { force: true });
            const endpoint: Endpoint = { path, clients: new Set(), server: createServer() };
            endpoint.server.on('connection', socket => this.#serve(endpoint, origin, socket));
            endpoint.server.on('error', () => this.#drop(key));
            endpoint.server.listen(path);
            endpoint.server.unref();
            this.#endpoints.set(key, endpoint);
            this.#trim();
            return path;
        } catch {
            return undefined;
        }
    }

    env(origin: SshRelayOrigin): Record<string, string> {
        const socket = this.socketFor(origin);
        return socket === undefined ? {} : { SSH_AUTH_SOCK: socket };
    }

    /** Lets go of the socket of a terminal or chat that is gone. */
    forget(origin: Pick<SshRelayOrigin, 'kind' | 'id'>): void {
        this.#drop(`${origin.kind}:${origin.id ?? ''}`);
    }

    readonly bind: SshDesktopBinder = channel => (this.#stopped ? undefined : this.#signers.bind(channel));

    stop(): void {
        this.#stopped = true;
        this.#signers.stop();
        for (const key of [...this.#endpoints.keys()]) this.#drop(key);
        if (this.#directory) rmSync(this.#directory, { recursive: true, force: true });
    }

    /** A private folder, emptied of what a killed daemon left. A data folder with a long path cannot hold sockets, so they go to a temporary one. */
    #folder(): string {
        if (this.#directory) return this.#directory;
        const { directory } = this.#options;
        if (Buffer.byteLength(directory) + 24 <= MAX_SOCKET_PATH) {
            rmSync(directory, { recursive: true, force: true });
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            chmodSync(directory, 0o700);
            this.#directory = directory;
        } else {
            this.#directory = mkdtempSync(join(tmpdir(), 'clowdy-ssh-'));
        }
        return this.#directory;
    }

    #trim(): void {
        for (const [key, endpoint] of this.#endpoints) {
            if (this.#endpoints.size <= MAX_SOCKETS) return;
            if (endpoint.clients.size === 0) this.#drop(key);
        }
    }

    #drop(key: string): void {
        const endpoint = this.#endpoints.get(key);
        if (!endpoint) return;
        this.#endpoints.delete(key);
        for (const client of endpoint.clients) client.destroy();
        endpoint.server.close();
        rmSync(endpoint.path, { force: true });
    }

    #serve(endpoint: Endpoint, origin: SshRelayOrigin, socket: Socket): void {
        if (this.#clients >= MAX_SSH_RELAY_CONNECTIONS) return void socket.destroy();
        this.#clients++;
        endpoint.clients.add(socket);
        const frames = new SshAgentFrames();
        const closed = new AbortController();
        const client = new AgentClient({
            origin,
            socket: endpoint.path,
            signal: closed.signal,
            signers: this.#signers,
            options: this.#options,
        });
        // One at a time and in order: a request to sign counts on the binding before it.
        let queue = Promise.resolve();
        socket.on('data', chunk => {
            try {
                for (const message of frames.push(chunk))
                    queue = queue.then(async () => {
                        if (closed.signal.aborted) return;
                        const reply = await client.answer(message).catch(() => SSH_AGENT_FAILURE);
                        if (!closed.signal.aborted) socket.write(sshAgentFrame(reply));
                    });
            } catch {
                socket.destroy();
            }
        });
        socket.on('error', () => socket.destroy());
        socket.once('close', () => {
            this.#clients--;
            endpoint.clients.delete(socket);
            closed.abort();
            client.close();
        });
    }
}

interface Waiter {
    clientIds: ReadonlySet<string>;
    blob: Uint8Array;
    settle: (desktop: Desktop | undefined) => void;
}

const advertisedSchema = z.object({
    clients: z.array(
        z.object({
            clientId: z.string().min(1).max(100),
            lastSeenAt: z.number().int().nonnegative(),
            keys: z.array(sshRelayAdvertisedKeySchema).min(1).max(MAX_SSH_RELAY_ADVERTISED_KEYS),
        })
    ),
});

interface Advertised {
    keys: SshRelayAdvertisedKey[];
    lastSeenAt: number;
}

interface Woken {
    at: number;
    cameBack: boolean;
    /** Whether this wake is in `missed` already: several programs can wait for one. */
    isCounted: boolean;
    /** Wakes in a row that nobody answered. */
    missed: number;
}

const agentKeyOf = ({ blob, comment }: SshRelayAdvertisedKey): SshAgentKey => ({
    blob: Uint8Array.from(Buffer.from(blob, 'base64')),
    comment,
});
const hasKey = (keys: readonly SshAgentKey[] | undefined, blob: Uint8Array) =>
    keys?.some(key => sameSshKey(key.blob, blob)) === true;

/** The clients that lend keys: those connected now, and those a push can bring back. */
class Signers {
    readonly #options: SshAgentsOptions;
    readonly #desktops = new Set<Desktop>();
    readonly #waiters = new Set<Waiter>();
    readonly #woken = new Map<string, Woken>();
    /** Clients that can be woken, the one seen last at the end. */
    readonly #advertised = new Map<string, Advertised>();
    #saved = '';
    #order = 0;

    constructor(options: SshAgentsOptions) {
        this.#options = options;
        this.#load();
    }

    readonly bind: SshDesktopBinder = channel => {
        if (this.#desktops.size >= MAX_SSH_RELAY_DESKTOPS) return undefined;
        const desktop: Desktop = { channel, activeAt: ++this.#order, heard: 0, pending: new Map() };
        this.#desktops.add(desktop);
        return {
            onMessage: message => {
                desktop.heard++;
                if (message.type === 'active') desktop.activeAt = ++this.#order;
                else if (message.type === 'hello') {
                    if (message.clientId) this.#identify(desktop, message.clientId);
                } else if (message.type === 'advertise') {
                    this.#advertise(message.clientId, message.wakeable ? message.keys : []);
                    desktop.keys = message.keys.map(agentKeyOf);
                    this.#identify(desktop, message.clientId);
                } else
                    desktop.pending.get(`${message.connection}:${message.seq}`)?.(
                        Uint8Array.from(Buffer.from(message.data, 'base64'))
                    );
            },
            onClose: () => {
                this.#desktops.delete(desktop);
                if (desktop.clientId) this.#seen(desktop.clientId);
                for (const settle of [...desktop.pending.values()]) settle(undefined);
            },
        };
    };

    /** The one its user was at last comes first. */
    connected(): Desktop[] {
        return [...this.#desktops]
            .filter(desktop => !desktop.channel.signal.aborted)
            .sort((a, b) => b.activeAt - a.activeAt);
    }

    isConnected(desktop: Desktop): boolean {
        return this.#desktops.has(desktop) && !desktop.channel.signal.aborted;
    }

    /** The keys of clients that can be woken, without the clients in `except`. */
    wakeableKeys(except: ReadonlySet<string | undefined>): SshAgentKey[] {
        this.#prune();
        return [...this.#advertised]
            .filter(([clientId]) => !except.has(clientId))
            .reverse()
            .flatMap(([, { keys }]) => keys.map(agentKeyOf));
    }

    /** Clients that are away, can be woken and have the key. */
    awayWith(blob: Uint8Array): string[] {
        this.#prune();
        const here = new Set(this.connected().map(({ clientId }) => clientId));
        return [...this.#advertised]
            .filter(([clientId, { keys }]) => !here.has(clientId) && hasKey(keys.map(agentKeyOf), blob))
            .map(([clientId]) => clientId);
    }

    /** Waits until one of `clientIds`, or another client with the key, is connected. */
    arrival(
        clientIds: string[],
        blob: Uint8Array,
        timeoutMs: number,
        signal: AbortSignal
    ): Promise<Desktop | undefined> {
        return new Promise(resolve => {
            const settle = (desktop: Desktop | undefined) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', gone);
                this.#waiters.delete(waiter);
                resolve(desktop);
            };
            const gone = () => settle(undefined);
            const waiter: Waiter = { clientIds: new Set(clientIds), blob, settle };
            const timer = setTimeout(() => {
                for (const clientId of clientIds) this.#missed(clientId);
                gone();
            }, timeoutMs);
            signal.addEventListener('abort', gone, { once: true });
            this.#waiters.add(waiter);
            if (signal.aborted) gone();
        });
    }

    /** Calls a client back. While one call is unanswered there is no other for a time; one that came and went since is called again once that time is over. */
    wake(wake: SshWake, isWanted: () => boolean): void {
        if (!isWanted()) return;
        const last = this.#woken.get(wake.clientId);
        const rest = last ? last.at + (this.#options.wakeIntervalMs ?? WAKE_INTERVAL_MS) - Date.now() : 0;
        if (last && rest > 0) {
            if (last.cameBack) setTimeout(() => this.wake(wake, isWanted), rest).unref();
            return;
        }
        this.#woken.set(wake.clientId, {
            at: Date.now(),
            cameBack: false,
            isCounted: false,
            missed: last?.missed ?? 0,
        });
        try {
            this.#options.onWake?.(wake);
        } catch (error) {
            console.warn('[clowdy] Could not wake a phone for its SSH key:', error);
        }
    }

    stop(): void {
        for (const desktop of [...this.#desktops]) desktop.channel.close();
        for (const waiter of [...this.#waiters]) waiter.settle(undefined);
    }

    #identify(desktop: Desktop, clientId: string): void {
        desktop.clientId = clientId;
        const woken = this.#woken.get(clientId);
        if (woken) Object.assign(woken, { cameBack: true, missed: 0 });
        this.#seen(clientId);
        // It may be asked before it has advertised again.
        desktop.keys ??= this.#advertised.get(clientId)?.keys.map(agentKeyOf);
        for (const waiter of [...this.#waiters])
            if (waiter.clientIds.has(clientId) || hasKey(desktop.keys, waiter.blob)) waiter.settle(desktop);
    }

    #advertise(clientId: string, keys: SshRelayAdvertisedKey[]): void {
        this.#advertised.delete(clientId);
        if (keys.length) this.#advertised.set(clientId, { keys, lastSeenAt: Date.now() });
        for (const oldest of this.#advertised.keys()) {
            if (this.#advertised.size <= MAX_ADVERTISED_CLIENTS) break;
            this.#advertised.delete(oldest);
            this.#woken.delete(oldest);
        }
        this.#save();
    }

    #seen(clientId: string): void {
        const entry = this.#advertised.get(clientId);
        if (!entry) return;
        this.#advertised.delete(clientId);
        this.#advertised.set(clientId, { ...entry, lastSeenAt: Date.now() });
        this.#save();
    }

    /** A wake ran out. After a few in a row the client is forgotten, until it connects and advertises again. */
    #missed(clientId: string): void {
        const woken = this.#woken.get(clientId);
        if (!woken || woken.cameBack || woken.isCounted) return;
        woken.isCounted = true;
        if (++woken.missed < MAX_MISSED_WAKES) return;
        this.#woken.delete(clientId);
        this.#advertised.delete(clientId);
        this.#save();
    }

    #prune(): void {
        const oldest = Date.now() - (this.#options.advertisedTtlMs ?? ADVERTISED_TTL_MS);
        const here = new Set(this.connected().map(({ clientId }) => clientId));
        for (const [clientId, { lastSeenAt }] of this.#advertised) {
            if (lastSeenAt > oldest || here.has(clientId)) continue;
            this.#advertised.delete(clientId);
            this.#woken.delete(clientId);
        }
        this.#save();
    }

    #load(): void {
        const { advertisedFile: file } = this.#options;
        if (!file || !existsSync(file)) return;
        try {
            const text = readFileSync(file, 'utf8');
            const { clients } = advertisedSchema.parse(JSON.parse(text));
            // A clock that was ahead must not keep a client for longer.
            for (const { clientId, keys, lastSeenAt } of clients.slice(-MAX_ADVERTISED_CLIENTS))
                this.#advertised.set(clientId, { keys, lastSeenAt: Math.min(lastSeenAt, Date.now()) });
            this.#saved = text;
            this.#prune();
        } catch {
            // Each client advertises its keys again when it connects.
            console.warn('[clowdy] Could not read the SSH keys of phones');
        }
    }

    #save(): void {
        const { advertisedFile: file } = this.#options;
        if (!file) return;
        const clients = [...this.#advertised].map(([clientId, entry]) => ({ clientId, ...entry }));
        const text = `${JSON.stringify({ clients })}\n`;
        if (text === this.#saved) return;
        const temp = `${file}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
            renameSync(temp, file);
            this.#saved = text;
        } catch (error) {
            rmSync(temp, { force: true });
            console.warn('[clowdy] Could not keep the SSH keys of a phone:', error);
        }
    }
}

interface AgentClientDeps {
    origin: SshRelayOrigin;
    socket: string;
    signal: AbortSignal;
    signers: Signers;
    options: SshAgentsOptions;
}

/** One program that talks to a stand-in agent. */
class AgentClient {
    readonly #deps: AgentClientDeps;
    readonly #id = randomUUID();
    /** The servers this program said it reached, for a signer that is asked later. */
    readonly #bindings: { message: Uint8Array; forwarded: boolean }[] = [];
    /** Signers that know this program, each with whether it took the bindings so far. */
    readonly #opened = new Map<Desktop, Promise<boolean>>();
    #seq = 0;
    #local: Promise<LocalAgent | undefined> | undefined;
    #command: Promise<SshCommand | undefined> | undefined;

    constructor(deps: AgentClientDeps) {
        this.#deps = deps;
    }

    async answer(message: Uint8Array): Promise<Uint8Array> {
        const type = message[0];
        const local = await this.#localAgent();
        if (type === SSH_AGENT.requestIdentities) {
            const [own, lent] = await Promise.all([local?.ask(message, LIST_TIMEOUT_MS), this.#lentKeys()]);
            const keys = own ? decodeSshAgentKeys(own) : [];
            for (const key of lent) if (!hasKey(keys, key.blob)) keys.push(key);
            return encodeSshAgentKeys(keys);
        }
        if (type === SSH_AGENT.signRequest) {
            const blob = new SshReader(message.subarray(1)).string();
            const own = await local?.ask(Uint8Array.of(SSH_AGENT.requestIdentities), LIST_TIMEOUT_MS);
            if (local && own && hasKey(decodeSshAgentKeys(own), blob))
                return (await local.ask(message, SIGN_TIMEOUT_MS)) ?? SSH_AGENT_FAILURE;
            return (await this.#signLent(message, blob)) ?? SSH_AGENT_FAILURE;
        }
        if (type === SSH_AGENT.extension && new SshReader(message.subarray(1)).text() === SSH_SESSION_BIND) {
            const answers = await Promise.all([
                local?.ask(message, LIST_TIMEOUT_MS),
                ...this.#deps.signers
                    .connected()
                    .map(desktop => this.#askDesktop(desktop, message, this.#listTimeoutMs)),
            ]);
            this.#keepBinding(message);
            return answers.some(answer => answer?.[0] === SSH_AGENT.success) ? SSH_AGENT_SUCCESS : SSH_AGENT_FAILURE;
        }
        // Adding, removing and locking keys is for the device's own agent. A desktop is never asked to change its keys.
        return (await local?.ask(message, LIST_TIMEOUT_MS)) ?? SSH_AGENT_FAILURE;
    }

    close(): void {
        void this.#local?.then(local => local?.close());
        for (const desktop of this.#opened.keys()) desktop.channel.send({ type: 'close', connection: this.#id });
    }

    get #listTimeoutMs(): number {
        return this.#deps.options.listTimeoutMs ?? LIST_TIMEOUT_MS;
    }

    #localAgent(): Promise<LocalAgent | undefined> {
        return (this.#local ??= (async () => {
            const path = await this.#deps.options.local?.();
            return path && path !== this.#deps.socket ? LocalAgent.connect(path) : undefined;
        })().catch(() => undefined));
    }

    #keepBinding(message: Uint8Array): void {
        const binding = parseSshSessionBind(message);
        if (!binding) return;
        // Past the limit, that the agent was forwarded still has to reach a signer, which then refuses.
        const isNews = binding.forwarded && !this.#bindings.some(({ forwarded }) => forwarded);
        if (this.#bindings.length < MAX_BINDINGS || isNews)
            this.#bindings.push({ message, forwarded: binding.forwarded });
    }

    /** What a signer lists now. Nothing when it does not answer. */
    async #listOf(desktop: Desktop): Promise<SshAgentKey[] | undefined> {
        const reply = await this.#askDesktop(desktop, Uint8Array.of(SSH_AGENT.requestIdentities), this.#listTimeoutMs);
        if (reply?.[0] !== SSH_AGENT.identitiesAnswer) return undefined;
        desktop.keys = decodeSshAgentKeys(reply);
        return desktop.keys;
    }

    async #lentKeys(): Promise<SshAgentKey[]> {
        const { signers } = this.#deps;
        const desktops = signers.connected();
        const lists = await Promise.all(desktops.map(desktop => this.#listOf(desktop)));
        // A phone in a pocket can look connected for a while: what it advertised stands in for its answer.
        const answered = new Set(desktops.filter((_, index) => lists[index]).map(({ clientId }) => clientId));
        return [...lists.flatMap(list => list ?? []), ...signers.wakeableKeys(answered)];
    }

    /** Asks the signer that has the key, and wakes one when none is connected. */
    async #signLent(message: Uint8Array, blob: Uint8Array): Promise<Uint8Array | undefined> {
        const { signers, signal } = this.#deps;
        const deadline = Date.now() + (this.#deps.options.signTimeoutMs ?? SIGN_TIMEOUT_MS);
        while (!signal.aborted) {
            const left = deadline - Date.now();
            if (left <= 0) return undefined;
            const desktop = (await this.#connectedWith(blob)) ?? (await this.#wakeFor(blob, left));
            if (!desktop) return undefined;
            const reply = await this.#askDesktop(desktop, message, Math.max(0, deadline - Date.now()));
            // One that went away before it answered may come back, or another may have the key.
            if (reply || signers.isConnected(desktop)) return reply;
        }
        return undefined;
    }

    async #connectedWith(blob: Uint8Array): Promise<Desktop | undefined> {
        const { signers } = this.#deps;
        const holder = () => signers.connected().find(({ keys }) => hasKey(keys, blob));
        const known = holder();
        if (known) return known;
        // A key can be new since the last list. With one that can be woken for it, only those never asked are worth the wait.
        const canWake = signers.awayWith(blob).length > 0;
        const unsure = signers.connected().filter(({ keys }) => !canWake || !keys);
        await Promise.all(unsure.map(desktop => this.#listOf(desktop)));
        // One that is too slow to list may still sign.
        return holder() ?? (canWake ? undefined : signers.connected().find(({ keys }) => !keys));
    }

    async #wakeFor(blob: Uint8Array, timeoutMs: number): Promise<Desktop | undefined> {
        const { signers, origin, signal } = this.#deps;
        const clientIds = signers.awayWith(blob);
        if (!clientIds.length) return undefined;
        let isSettled = false;
        // Before the command is looked for: it may connect meanwhile.
        const arrival = signers.arrival(clientIds, blob, timeoutMs, signal).finally(() => {
            isSettled = true;
        });
        const asked = await this.#asked();
        for (const clientId of clientIds)
            signers.wake({ clientId, origin: this.#describe(origin), ...asked }, () => !isSettled && !signal.aborted);
        return arrival;
    }

    #asked(): Promise<SshCommand | undefined> {
        const { options, socket } = this.#deps;
        return (this.#command ??= (options.commandOf ?? sshCommandOf)(socket).catch(() => undefined));
    }

    #describe(origin: SshRelayOrigin): SshRelayOrigin {
        const title = origin.kind === 'chat' && origin.id ? this.#deps.options.chatTitle?.(origin.id) : origin.title;
        return {
            kind: origin.kind,
            ...(origin.id && { id: origin.id }),
            ...(title && { title: title.slice(0, 300) }),
        };
    }

    /** Tells a signer of this program and of the servers it reached. False when it did not take that in: it is then asked nothing. */
    async #open(desktop: Desktop): Promise<boolean> {
        const asked = await this.#asked();
        // Gone while its command was looked for: nothing would close it on the desktop again.
        if (this.#deps.signal.aborted) return false;
        desktop.channel.send({
            type: 'open',
            connection: this.#id,
            origin: this.#describe(this.#deps.origin),
            ...(asked && { command: asked.command, ...(asked.host && { host: asked.host }) }),
        });
        for (const { message } of this.#bindings)
            if (!(await this.#send(desktop, message, this.#listTimeoutMs))) return false;
        return true;
    }

    async #askDesktop(desktop: Desktop, message: Uint8Array, timeoutMs: number): Promise<Uint8Array | undefined> {
        if (!this.#deps.signers.isConnected(desktop)) return undefined;
        let opened = this.#opened.get(desktop);
        if (!opened) {
            opened = this.#open(desktop);
            this.#opened.set(desktop, opened);
        }
        return (await opened) ? this.#send(desktop, message, timeoutMs) : undefined;
    }

    #send(desktop: Desktop, message: Uint8Array, timeoutMs: number): Promise<Uint8Array | undefined> {
        const { signal, signers } = this.#deps;
        if (signal.aborted || !signers.isConnected(desktop)) return Promise.resolve(undefined);
        const seq = this.#seq++;
        const key = `${this.#id}:${seq}`;
        return new Promise(resolve => {
            const settle = (reply: Uint8Array | undefined) => {
                clearTimeout(timer);
                signal.removeEventListener('abort', gone);
                desktop.pending.delete(key);
                resolve(reply?.length ? reply : undefined);
            };
            const gone = () => settle(undefined);
            const heard = desktop.heard;
            const timer = setTimeout(() => {
                gone();
                // Only a signature waits for a person. A phone silent on anything else is asleep behind an open socket, and is woken once that is closed.
                if (message[0] !== SSH_AGENT.signRequest && desktop.clientId && desktop.heard === heard)
                    desktop.channel.close();
            }, timeoutMs);
            signal.addEventListener('abort', gone, { once: true });
            desktop.pending.set(key, settle);
            desktop.channel.send({
                type: 'message',
                connection: this.#id,
                seq,
                data: Buffer.from(message).toString('base64'),
            });
        });
    }
}

/** A connection to the agent the device already has. Kept for the client's life, since an agent remembers a binding for a connection. */
class LocalAgent {
    readonly #socket: Socket;
    readonly #frames = new SshAgentFrames();
    #waiting: ((reply: Uint8Array | undefined) => void) | undefined;

    private constructor(socket: Socket) {
        this.#socket = socket;
        socket.on('data', chunk => {
            try {
                for (const reply of this.#frames.push(chunk)) this.#settle(reply);
            } catch {
                socket.destroy();
            }
        });
        socket.on('error', () => socket.destroy());
        socket.on('close', () => this.#settle(undefined));
    }

    static connect(path: string): Promise<LocalAgent | undefined> {
        return new Promise(resolve => {
            const socket = createConnection(path);
            socket.once('error', () => resolve(undefined));
            socket.once('connect', () => resolve(new LocalAgent(socket)));
        });
    }

    ask(message: Uint8Array, timeoutMs: number): Promise<Uint8Array | undefined> {
        if (this.#socket.destroyed || this.#waiting) return Promise.resolve(undefined);
        return new Promise(resolve => {
            // A late answer would be taken for the next one's, so an agent that does not answer in time is let go.
            const timer = setTimeout(() => this.#socket.destroy(), timeoutMs);
            this.#waiting = reply => {
                clearTimeout(timer);
                resolve(reply);
            };
            this.#socket.write(sshAgentFrame(message));
        });
    }

    close(): void {
        this.#socket.destroy();
    }

    #settle(reply: Uint8Array | undefined): void {
        const waiting = this.#waiting;
        this.#waiting = undefined;
        waiting?.(reply);
    }
}
