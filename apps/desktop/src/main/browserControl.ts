import {
    BROWSER_ACTION_TYPES,
    BROWSER_CONTRACT_VERSION,
    BROWSER_ERROR,
    browserRequestSchema,
    terminalTokenProtocol,
} from '@clowdy/protocol';

import type { BrowserHello, BrowserResultMessage } from '@clowdy/protocol';
import type { DaemonAddress } from './remote/connection';

/** An id the daemon could echo back: the contract caps them, and a longer one would only make the daemon close the socket. */
const echoable = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 200;

/**
 * The desktop's end of the browser contract (`@clowdy/protocol`, `browser.ts`): it opens the daemon's socket, says hello with the version it speaks and
 * the actions it answers, and answers every request. No action is built yet, so each one gets `unsupported`; a remote environment is refused with its own
 * sentence before anything else, because remote pages are not contained yet. The socket is owned by the main process; a site never receives the token.
 */
export class BrowserControl {
    #socket?: WebSocket;
    #identity = '';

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
        const answer = (message: Omit<BrowserResultMessage, 'type'>) =>
            socket.send(JSON.stringify({ type: 'result', ...message }));
        socket.addEventListener('open', () => {
            if (socket !== this.#socket) return;
            const hello: BrowserHello = {
                type: 'hello',
                version: BROWSER_CONTRACT_VERSION,
                actions: [...BROWSER_ACTION_TYPES],
            };
            socket.send(JSON.stringify(hello));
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
            const request = browserRequestSchema.safeParse(value);
            if (!request.success) {
                const { type, leaseId, actionId } = (value ?? {}) as Record<string, unknown>;
                if (type === 'action' && echoable(leaseId) && echoable(actionId))
                    answer({ leaseId, actionId, error: BROWSER_ERROR.invalidAction });
                else socket.close();
                return;
            }
            const { leaseId, actionId } = request.data;
            answer({
                leaseId,
                actionId,
                error: remote ? BROWSER_ERROR.remoteUnavailable : BROWSER_ERROR.unsupported,
            });
        });
        socket.addEventListener('close', () => {
            if (this.#socket === socket) this.close();
        });
        socket.addEventListener('error', () => {
            if (this.#socket === socket) this.close();
        });
    }

    close(): void {
        const socket = this.#socket;
        this.#socket = undefined;
        this.#identity = '';
        socket?.close();
    }
}
