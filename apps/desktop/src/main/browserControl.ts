import { terminalTokenProtocol } from '@clowdy/protocol';

import type { NativeBrowserAction } from './browser';
import type { DaemonAddress } from './remote/connection';

interface Request {
    type: 'action';
    actionId: string;
    leaseId: string;
    runId: string;
    chatId: string;
    action: NativeBrowserAction;
}

function request(value: unknown): Request | undefined {
    if (!value || typeof value !== 'object') return;
    const item = value as Record<string, unknown>;
    if (
        item.type !== 'action' ||
        !['actionId', 'leaseId', 'runId', 'chatId'].every(
            k => typeof item[k] === 'string' && (item[k] as string).length <= 200
        )
    )
        return;
    if (!item.action || typeof item.action !== 'object') return;
    const action = item.action as Record<string, unknown>;
    const number = (key: string) =>
        typeof action[key] === 'number' && Number.isFinite(action[key]) && Math.abs(action[key] as number) <= 32768;
    switch (action.type) {
        case 'open':
        case 'navigate':
            if (typeof action.url !== 'string' || action.url.length > 8192) return;
            break;
        case 'inspect':
        case 'screenshot':
            break;
        case 'click':
            if (!number('x') || !number('y')) return;
            break;
        case 'type':
            if (typeof action.text !== 'string' || action.text.length > 16000) return;
            break;
        case 'key':
            if (typeof action.key !== 'string' || action.key.length > 64 || !action.key.length) return;
            break;
        case 'scroll':
            if (!number('x') || !number('y') || !number('deltaX') || !number('deltaY')) return;
            break;
        default:
            return;
    }
    return value as Request;
}

/** The socket is owned by the desktop main process; a site never receives the token. */
export class BrowserControl {
    #socket?: WebSocket;
    #identity = '';
    #leases = new Set<string>();
    #inflight = new Map<string, Promise<void>>();
    #released = new Set<string>();
    #takingOver = new Map<string, string>();

    constructor(
        private readonly execute: (request: Request, remote: boolean, valid: () => boolean) => Promise<unknown>,
        private readonly revoke: (leaseId: string, disconnected?: boolean) => void,
        private readonly released: (leaseId: string) => void = () => undefined
    ) {}

    setDaemon(address: DaemonAddress | undefined, remote: boolean): void {
        const identity = address ? `${address.url}\0${address.token}\0${remote}` : '';
        if (identity === this.#identity && this.#socket && this.#socket.readyState < WebSocket.CLOSING) return;
        this.close();
        if (!address) return;
        this.#identity = identity;
        const url = new URL('/v1/browser/control', address.url);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const socket = new WebSocket(url, ['clowdy.browser.v1', terminalTokenProtocol(address.token)]);
        this.#socket = socket;
        socket.addEventListener('open', () => {
            if (socket !== this.#socket) return;
            for (const [leaseId, daemon] of this.#takingOver) {
                if (daemon === this.#identity) socket.send(JSON.stringify({ type: 'takeover', leaseId }));
            }
        });
        socket.addEventListener('message', event => {
            if (socket !== this.#socket || typeof event.data !== 'string' || event.data.length > 100_000) return;
            let value: unknown;
            try {
                value = JSON.parse(event.data);
            } catch {
                socket.close();
                return;
            }
            if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'revoke') {
                const leaseId = (value as { leaseId?: unknown }).leaseId;
                if (typeof leaseId === 'string') this.takeover(leaseId);
                return;
            }
            if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'released') {
                const leaseId = (value as { leaseId?: unknown }).leaseId;
                if (typeof leaseId === 'string') {
                    this.#released.add(leaseId);
                    this.#finishRelease(leaseId);
                }
                return;
            }
            const action = request(value);
            if (!action) {
                const invalid = value as { type?: unknown; leaseId?: unknown; actionId?: unknown };
                if (
                    invalid?.type === 'action' &&
                    typeof invalid.leaseId === 'string' &&
                    typeof invalid.actionId === 'string'
                ) {
                    socket.send(
                        JSON.stringify({
                            type: 'result',
                            leaseId: invalid.leaseId,
                            actionId: invalid.actionId,
                            error: 'Invalid browser action',
                        })
                    );
                } else socket.close();
                return;
            }
            if (remote) {
                socket.send(
                    JSON.stringify({
                        type: 'result',
                        leaseId: action.leaseId,
                        actionId: action.actionId,
                        error: 'Browser control is unavailable for remote environments',
                    })
                );
                return;
            }
            if (action.action.type === 'open') this.#leases.add(action.leaseId);
            if (!this.#leases.has(action.leaseId)) return;
            const valid = () =>
                socket === this.#socket && socket.readyState === WebSocket.OPEN && this.#leases.has(action.leaseId);
            const pending = this.execute(action, remote, valid)
                .then(
                    result => {
                        if (valid())
                            socket.send(
                                JSON.stringify({
                                    type: 'result',
                                    leaseId: action.leaseId,
                                    actionId: action.actionId,
                                    result,
                                })
                            );
                    },
                    error => {
                        if (valid())
                            socket.send(
                                JSON.stringify({
                                    type: 'result',
                                    leaseId: action.leaseId,
                                    actionId: action.actionId,
                                    error: error instanceof Error ? error.message : 'Browser action failed',
                                })
                            );
                    }
                )
                .catch(() => undefined)
                .finally(() => {
                    this.#inflight.delete(action.leaseId);
                    this.#finishRelease(action.leaseId);
                });
            this.#inflight.set(action.leaseId, pending);
        });
        socket.addEventListener('close', () => {
            if (this.#socket === socket) this.close();
        });
        socket.addEventListener('error', () => {
            if (this.#socket === socket) this.close();
        });
    }

    takeover(leaseId: string): void {
        if (!this.#leases.has(leaseId)) return;
        this.#takingOver.set(leaseId, this.#identity);
        this.revokeLease(leaseId);
        if (this.#socket?.readyState === WebSocket.OPEN)
            this.#socket.send(JSON.stringify({ type: 'takeover', leaseId }));
    }

    #finishRelease(leaseId: string): void {
        if (!this.#released.has(leaseId) || this.#inflight.has(leaseId)) return;
        this.#released.delete(leaseId);
        this.#takingOver.delete(leaseId);
        this.released(leaseId);
    }

    revokeLease(leaseId: string): void {
        if (!this.#leases.delete(leaseId)) return;
        this.revoke(leaseId);
    }

    close(): void {
        const socket = this.#socket;
        const identity = this.#identity;
        this.#socket = undefined;
        this.#identity = '';
        for (const leaseId of this.#leases) {
            this.#takingOver.set(leaseId, identity);
            this.revokeLease(leaseId);
        }
        for (const leaseId of this.#takingOver.keys()) this.revoke(leaseId, true);
        socket?.close();
    }
}
