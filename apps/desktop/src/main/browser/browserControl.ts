import {
    BROWSER_ACTION_TYPES,
    BROWSER_CONTRACT_VERSION,
    BROWSER_ERROR,
    browserRequestSchema,
    terminalTokenProtocol,
} from '@clowdy/protocol';

import type {
    BrowserActionRequest,
    BrowserContext,
    BrowserHello,
    BrowserResult,
    BrowserResultMessage,
} from '@clowdy/protocol';
import type { DaemonAddress } from '../remote/connection';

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

    readonly #ended = new Set<string>();
    readonly #closing = new Map<string, AbortController>();
    constructor(
        private readonly endLease: (leaseId: string) => void = () => undefined,
        private readonly execute?: (
            request: BrowserActionRequest,
            valid: () => boolean
        ) => Promise<BrowserResult | BrowserContext>,
        private readonly disconnect: () => void = () => undefined,
        private readonly activity: (leaseId: string, callTitle?: string) => void = () => undefined,
        private readonly native?: {
            execute(request: { chatId: string; actionId: string; name: string; arguments: string }): Promise<string>;
            cancel(actionId: string): void;
            close(): void;
        },
        private readonly tabs?: (request: {
            chatId: string;
            spaceId: string;
            mark?: { tabId: string; marker: 'deliverable' | 'handoff' };
        }) => Promise<string>,
        private readonly closeTab?: (
            request: { chatId: string; spaceId: string; tabId: string },
            signal: AbortSignal
        ) => Promise<void>
    ) {}

    state(leaseId: string, state: 'active' | 'paused' | 'handed_off' | 'ended'): void {
        if (this.#socket?.readyState === WebSocket.OPEN)
            this.#socket.send(JSON.stringify({ type: 'state', leaseId, state }));
    }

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
            if (request.data.type === 'native-computer-cancel') {
                this.#closing.get(request.data.actionId)?.abort();
                this.native?.cancel(request.data.actionId);
                return;
            }
            if (request.data.type === 'native-computer') {
                const action = request.data;
                const answerNative = (data: { result?: string; error?: string }) => {
                    if (socket === this.#socket && socket.readyState === WebSocket.OPEN)
                        socket.send(
                            JSON.stringify({ type: 'native-computer-result', actionId: action.actionId, ...data })
                        );
                };
                if (action.name === 'browser_close_tab' && !remote && this.closeTab) {
                    let data: { spaceId?: unknown; tabId?: unknown } = {};
                    try {
                        const parsed: unknown = JSON.parse(action.arguments);
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
                    } catch {
                        /* rejected below */
                    }
                    if (
                        typeof data.spaceId !== 'string' ||
                        !data.spaceId ||
                        typeof data.tabId !== 'string' ||
                        !data.tabId
                    )
                        answerNative({ error: BROWSER_ERROR.invalidAction });
                    else {
                        const controller = new AbortController();
                        this.#closing.set(action.actionId, controller);
                        void this.closeTab(
                            { chatId: action.chatId, spaceId: data.spaceId, tabId: data.tabId },
                            controller.signal
                        )
                            .then(
                                () => answerNative({ result: '' }),
                                error =>
                                    answerNative({
                                        error:
                                            error instanceof Error
                                                ? error.message.slice(0, 2048)
                                                : 'Browser tab close failed',
                                    })
                            )
                            .finally(() => this.#closing.delete(action.actionId));
                    }
                } else if (action.name === 'browser_tabs' && !remote && this.tabs) {
                    let data: { spaceId?: unknown; tabId?: unknown; marker?: unknown } = {};
                    try {
                        data = JSON.parse(action.arguments);
                    } catch {
                        /* rejected below */
                    }
                    if (
                        !data ||
                        typeof data.spaceId !== 'string' ||
                        !data.spaceId ||
                        ((data.tabId !== undefined || data.marker !== undefined) &&
                            (typeof data.tabId !== 'string' ||
                                !data.tabId ||
                                (data.marker !== 'deliverable' && data.marker !== 'handoff')))
                    )
                        answerNative({ error: BROWSER_ERROR.invalidAction });
                    else
                        void this.tabs({
                            chatId: action.chatId,
                            spaceId: data.spaceId,
                            ...(typeof data.tabId === 'string' &&
                            (data.marker === 'deliverable' || data.marker === 'handoff')
                                ? { mark: { tabId: data.tabId, marker: data.marker } }
                                : {}),
                        }).then(
                            result => answerNative({ result }),
                            () => answerNative({ error: BROWSER_ERROR.tabHidden })
                        );
                } else if (
                    remote ||
                    !this.native ||
                    action.name === 'browser_tabs' ||
                    action.name === 'browser_close_tab'
                ) {
                    answerNative({ error: remote ? BROWSER_ERROR.remoteUnavailable : BROWSER_ERROR.unsupported });
                } else {
                    void this.native.execute(action).then(
                        result => answerNative({ result }),
                        error =>
                            answerNative({
                                error: error instanceof Error ? error.message.slice(0, 2048) : 'Computer action failed',
                            })
                    );
                }
                return;
            }
            if (request.data.type === 'end') {
                this.#ended.add(request.data.leaseId);
                this.endLease(request.data.leaseId);
                return;
            }
            if (request.data.type === 'activity') {
                if (!remote && !this.#ended.has(request.data.leaseId))
                    this.activity(request.data.leaseId, request.data.callTitle);
                return;
            }
            const { leaseId, actionId } = request.data;
            const action = request.data;
            if (remote || !this.execute) {
                answer({
                    leaseId,
                    actionId,
                    error: remote ? BROWSER_ERROR.remoteUnavailable : BROWSER_ERROR.unsupported,
                });
                return;
            }
            const valid = () => socket === this.#socket && !this.#ended.has(leaseId);
            void this.execute(action, valid).then(
                result => {
                    if (!valid()) return;
                    answer({ leaseId, actionId, result });
                    if (action.action.type === 'handoff') this.state(leaseId, 'handed_off');
                },
                error => {
                    if (valid())
                        answer({
                            leaseId,
                            actionId,
                            error: error instanceof Error ? error.message.slice(0, 2048) : 'Browser action failed',
                        });
                }
            );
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
        this.#ended.clear();
        for (const controller of this.#closing.values()) controller.abort();
        this.#closing.clear();
        this.native?.close();
        if (socket) this.disconnect();
        socket?.close();
    }
}
