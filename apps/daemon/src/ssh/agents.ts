import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    decodeSshAgentKeys,
    encodeSshAgentKeys,
    MAX_SSH_RELAY_CONNECTIONS,
    MAX_SSH_RELAY_DESKTOPS,
    SSH_AGENT,
    SSH_AGENT_FAILURE,
    SSH_AGENT_SUCCESS,
    SSH_APPROVAL_TIMEOUT_MS,
    SSH_SESSION_BIND,
    SshAgentFrames,
    SshReader,
    type SshRelayOrigin,
    sameSshKey,
    sshAgentFrame,
} from '@clowdy/protocol';

import { type SshCommand, sshCommandOf } from './command';

import type { SshDesktop, SshDesktopBinder } from './channel';

/** The longest path a Unix socket can have, one less on macOS than on Linux. */
const MAX_SOCKET_PATH = 100;
/** Sockets kept open. The oldest idle one goes when there are more; its chat gets the same path again at its next turn. */
const MAX_SOCKETS = 256;
const LIST_TIMEOUT_MS = 5_000;
/** Past the desktop's own limit, so its answer is the one that counts, plus the time a person needs at the key's own prompt. */
const SIGN_TIMEOUT_MS = SSH_APPROVAL_TIMEOUT_MS + 45_000;

export interface SshAgentsOptions {
    /** Where the sockets are made. */
    directory: string;
    /** The agent the device already has, whose keys come first. */
    local?: () => string | undefined | Promise<string | undefined>;
    /** The title of a chat, read when it asks. */
    chatTitle?: (chatId: string) => string | undefined;
    commandOf?: (socket: string) => Promise<SshCommand | undefined>;
}

interface Desktop {
    channel: SshDesktop;
    activeAt: number;
    pending: Map<string, (reply: Uint8Array | undefined) => void>;
}

interface Endpoint {
    server: Server;
    path: string;
    clients: Set<Socket>;
}

/**
 * The stand-in SSH agents of this device. A chat, a terminal and the daemon's own git writes each have a socket that speaks the ssh-agent protocol and holds no key: a
 * request goes to the agent the device already has when that has the key, else to a desktop that lends its own, which asks its user. With neither, it is an agent with no
 * keys. A socket of its own says where a request comes from; it separates nothing, as programs of this account can open any of them.
 */
export class SshAgents {
    readonly #options: SshAgentsOptions;
    readonly #endpoints = new Map<string, Endpoint>();
    readonly #desktops = new Set<Desktop>();
    #directory: string | undefined;
    #clients = 0;
    #order = 0;
    #stopped = false;

    constructor(options: SshAgentsOptions) {
        this.#options = options;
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

    readonly bind: SshDesktopBinder = channel => {
        if (this.#stopped || this.#desktops.size >= MAX_SSH_RELAY_DESKTOPS) return undefined;
        const desktop: Desktop = { channel, activeAt: ++this.#order, pending: new Map() };
        this.#desktops.add(desktop);
        return {
            onMessage: message => {
                if (message.type === 'active') desktop.activeAt = ++this.#order;
                if (message.type !== 'reply') return;
                desktop.pending.get(`${message.connection}:${message.seq}`)?.(
                    Uint8Array.from(Buffer.from(message.data, 'base64'))
                );
            },
            onClose: () => {
                this.#desktops.delete(desktop);
                for (const settle of [...desktop.pending.values()]) settle(undefined);
            },
        };
    };

    stop(): void {
        this.#stopped = true;
        for (const desktop of [...this.#desktops]) desktop.channel.close();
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

    /** The desktop its user was at last. */
    #desktop(): Desktop | undefined {
        return [...this.#desktops].sort((a, b) => b.activeAt - a.activeAt)[0];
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
            desktop: this.#desktop(),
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

interface AgentClientDeps {
    origin: SshRelayOrigin;
    socket: string;
    signal: AbortSignal;
    desktop: Desktop | undefined;
    options: SshAgentsOptions;
}

/** One program that talks to a stand-in agent. It keeps the desktop it began with. */
class AgentClient {
    readonly #deps: AgentClientDeps;
    readonly #id = randomUUID();
    #seq = 0;
    #opened: Promise<void> | undefined;
    #local: Promise<LocalAgent | undefined> | undefined;

    constructor(deps: AgentClientDeps) {
        this.#deps = deps;
    }

    async answer(message: Uint8Array): Promise<Uint8Array> {
        const type = message[0];
        const local = await this.#localAgent();
        if (type === SSH_AGENT.requestIdentities) {
            const [own, lent] = await Promise.all([
                local?.ask(message, LIST_TIMEOUT_MS),
                this.#askDesktop(message, LIST_TIMEOUT_MS),
            ]);
            const keys = own ? decodeSshAgentKeys(own) : [];
            for (const key of lent ? decodeSshAgentKeys(lent) : [])
                if (!keys.some(known => sameSshKey(known.blob, key.blob))) keys.push(key);
            return encodeSshAgentKeys(keys);
        }
        if (type === SSH_AGENT.signRequest) {
            const blob = new SshReader(message.subarray(1)).string();
            const own = await local?.ask(Uint8Array.of(SSH_AGENT.requestIdentities), LIST_TIMEOUT_MS);
            if (local && own && decodeSshAgentKeys(own).some(key => sameSshKey(key.blob, blob)))
                return (await local.ask(message, SIGN_TIMEOUT_MS)) ?? SSH_AGENT_FAILURE;
            return (await this.#askDesktop(message, SIGN_TIMEOUT_MS)) ?? SSH_AGENT_FAILURE;
        }
        if (type === SSH_AGENT.extension && new SshReader(message.subarray(1)).text() === SSH_SESSION_BIND) {
            const answers = await Promise.all([
                local?.ask(message, LIST_TIMEOUT_MS),
                this.#askDesktop(message, LIST_TIMEOUT_MS),
            ]);
            return answers.some(answer => answer?.[0] === SSH_AGENT.success) ? SSH_AGENT_SUCCESS : SSH_AGENT_FAILURE;
        }
        // Adding, removing and locking keys is for the device's own agent. A desktop is never asked to change its keys.
        return (await local?.ask(message, LIST_TIMEOUT_MS)) ?? SSH_AGENT_FAILURE;
    }

    close(): void {
        void this.#local?.then(local => local?.close());
        if (this.#opened) this.#deps.desktop?.channel.send({ type: 'close', connection: this.#id });
    }

    #localAgent(): Promise<LocalAgent | undefined> {
        return (this.#local ??= (async () => {
            const path = await this.#deps.options.local?.();
            return path && path !== this.#deps.socket ? LocalAgent.connect(path) : undefined;
        })().catch(() => undefined));
    }

    async #open(desktop: Desktop): Promise<void> {
        const { origin, socket, options, signal } = this.#deps;
        const asked = await (options.commandOf ?? sshCommandOf)(socket).catch(() => undefined);
        // Gone while its command was looked for: nothing would close it on the desktop again.
        if (signal.aborted) return;
        const title = origin.kind === 'chat' && origin.id ? options.chatTitle?.(origin.id) : origin.title;
        desktop.channel.send({
            type: 'open',
            connection: this.#id,
            origin: {
                kind: origin.kind,
                ...(origin.id && { id: origin.id }),
                ...(title && { title: title.slice(0, 300) }),
            },
            ...(asked && { command: asked.command, ...(asked.host && { host: asked.host }) }),
        });
    }

    async #askDesktop(message: Uint8Array, timeoutMs: number): Promise<Uint8Array | undefined> {
        const { desktop, signal } = this.#deps;
        if (!desktop || desktop.channel.signal.aborted) return undefined;
        await (this.#opened ??= this.#open(desktop));
        if (signal.aborted || desktop.channel.signal.aborted) return undefined;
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
            const timer = setTimeout(gone, timeoutMs);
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
