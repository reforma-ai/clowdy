import { PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';

import { parseHealth } from '../daemonProbe';
import { openDirectProxy } from './directProxy';

import type { RemoteEnvironment, RemoteStatus } from '../../shared/remote';
import type { ConnectionDeps, ConnectionListener, DaemonAddress } from './connection';

/** A direct connection retains its loopback listener while the server reconnects. */
export class DirectConnection {
    #stopped = false;
    #proxy?: Awaited<ReturnType<typeof openDirectProxy>>;
    #timer?: ReturnType<typeof setTimeout>;
    #status: RemoteStatus = { state: 'idle' };
    #address?: DaemonAddress;
    #connected = false;
    #startedAt?: number;
    #daemonRestarted = false;
    #checking = false;
    #abort = new AbortController();
    constructor(
        readonly environment: RemoteEnvironment,
        private readonly token: string | undefined,
        private readonly deps: ConnectionDeps,
        private readonly listener: ConnectionListener,
        private readonly open = openDirectProxy
    ) {}
    get status() {
        return this.#status;
    }
    get address() {
        return this.#address;
    }
    get daemonRestarted() {
        return this.#daemonRestarted;
    }
    #set(status: RemoteStatus) {
        this.#status = status;
        this.listener.status(status);
    }
    async start(): Promise<RemoteStatus> {
        this.#set({ state: 'connecting' });
        if (!this.token || !this.environment.port || !this.environment.pinnedAddress) {
            this.#set({ state: 'failed', failure: 'auth', message: 'Enter the server token in the server settings' });
            return this.#status;
        }
        try {
            const opening = this.open(this.environment.pinnedAddress, this.environment.port);
            const cancelled = new Promise<undefined>(resolve =>
                this.#abort.signal.addEventListener('abort', () => resolve(undefined), { once: true })
            );
            const proxy = await Promise.race([opening, cancelled]);
            if (!proxy) {
                void opening.then(
                    late => late.close(),
                    () => undefined
                );
                return this.#status;
            }
            if (this.#stopped) {
                await proxy.close();
                return this.#status;
            }
            this.#proxy = proxy;
            await this.#probe();
        } catch {
            if (!this.#stopped)
                this.#set({
                    state: 'failed',
                    failure: 'unreachable',
                    message: 'Could not reach the server. Check its address and network',
                });
        }
        return this.#status;
    }
    async #probe(): Promise<void> {
        if (!this.#proxy || !this.token || this.#stopped || this.#checking) return;
        this.#checking = true;
        const answer = await this.deps.get(this.#proxy.port, ROUTES.health, {
            headers: { Authorization: `Bearer ${this.token}` },
            timeoutMs: 2000,
        });
        this.#checking = false;
        if (this.#stopped) return;
        if (answer.kind === 'answer' && (answer.status === 401 || answer.status === 403)) {
            this.#proxy.disable();
            this.#address = undefined;
            this.#set({
                state: 'failed',
                failure: 'auth',
                message: 'The server refused the token. Update it in the server settings',
            });
            return;
        }
        const health = answer.kind === 'answer' && answer.status === 200 ? parseHealth(answer.body) : undefined;
        if (health && health.protocol !== PROTOCOL_VERSION) {
            this.#proxy.disable();
            this.#address = undefined;
            this.#set({
                state: 'failed',
                failure: 'protocol-mismatch',
                message: 'The app and server need compatible versions',
            });
            return;
        }
        if (health) {
            if (this.#startedAt !== undefined && this.#startedAt !== health.startedAt) this.#daemonRestarted = true;
            this.#startedAt = health.startedAt;
            if (!this.#address) {
                this.#address = { url: `http://127.0.0.1:${this.#proxy.port}`, token: this.token };
                this.listener.address(this.#address);
            }
            this.#connected = true;
            this.#set({
                state: 'connected',
                serverVersion: health.version,
                protocol: health.protocol,
                ...(this.#daemonRestarted && { notice: 'The server restarted while disconnected' }),
            });
        } else if (this.#connected) {
            this.#set({ state: 'reconnecting', since: this.deps.now(), reason: 'Waiting for the server' });
        } else {
            this.#set({
                state: 'failed',
                failure: 'unreachable',
                message: 'Could not reach the server. Check its address and network',
            });
            return;
        }
        this.#timer = setTimeout(() => void this.#probe(), 5000);
        this.#timer.unref();
    }
    dispose(): void {
        this.#stopped = true;
        this.#abort.abort();
        if (this.#timer) clearTimeout(this.#timer);
        this.#address = undefined;
        if (this.#proxy) void this.#proxy.close();
    }
    async stop(): Promise<void> {
        const proxy = this.#proxy;
        this.#proxy = undefined;
        this.dispose();
        await proxy?.close();
    }
}
