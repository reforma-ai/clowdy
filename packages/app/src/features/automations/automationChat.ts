import { makeAutoObservable, observableRef, runInAction } from 'mobx';

import { SseParser } from '../../daemon/sse';
import { RunStream } from '../../stores/StreamStore';
import { type AutomationsFailure, failureOf } from './automationsApi';

import type { CommandResult, HistoryChanges, HistoryPage, StreamItem } from '@clowdy/protocol';
import type { CommandInput, Transport } from '../../daemon/transport';
import type { AutomationsStore } from './AutomationsStore';

/** How often an open chat is asked what is new while no event stream tells it. */
const POLL_MS = 2_000;
/** With an event stream this only catches what it missed. */
const STREAM_POLL_MS = 15_000;
/** Events come in bursts while an agent writes. */
const SETTLE_MS = 120;

const id = encodeURIComponent;

/**
 * The chat of a step, read from the device of its run through Cloud, by plain requests and an event stream. The app's own connection to the device does not show such
 * a chat, and the way for members of the Space takes no live socket.
 */
export class AutomationChat {
    stream: RunStream | undefined;
    failure: AutomationsFailure | undefined;
    /** The first answer is in, also when the chat is still empty. */
    isRead = false;
    isSending = false;
    /** What was written here, with the newest item of the chat at that moment. */
    private sent: { text: string; after: number }[] = [];
    #timer: ReturnType<typeof setTimeout> | undefined;
    #isReading = false;
    #stopEvents: (() => void) | undefined;
    #isStreaming = false;
    #isOpen = false;

    constructor(
        private readonly store: AutomationsStore,
        private readonly place: { machineId: string; projectId: string | undefined; chatId: string }
    ) {
        makeAutoObservable<AutomationChat, 'store' | 'place'>(this, {
            store: false,
            place: false,
            stream: observableRef,
            failure: observableRef,
        });
    }

    get items(): StreamItem[] {
        return this.stream?.items ?? [];
    }

    /** Messages the agent has not taken yet: it reads them when it comes to rest, and only then are they in the chat. */
    get waiting(): string[] {
        return this.sent
            .filter(
                ({ text, after }) =>
                    !this.items.some(({ seq, body }) => seq > after && body.kind === 'user' && body.text.includes(text))
            )
            .map(({ text }) => text);
    }

    /** Keeps the chat current until the page that shows it goes away. */
    open(): () => void {
        this.#isOpen = true;
        this.#follow();
        void this.#read();
        return () => {
            this.#isOpen = false;
            clearTimeout(this.#timer);
            this.#stopEvents?.();
            this.#stopEvents = undefined;
            this.stream?.dispose();
        };
    }

    retry(): void {
        this.failure = undefined;
        void this.#read();
    }

    async #read(): Promise<void> {
        if (this.#isReading || !this.#isOpen) return;
        this.#isReading = true;
        clearTimeout(this.#timer);
        try {
            if (!this.stream) await this.#find();
            else {
                await this.stream.reload(false, true);
                if (this.stream.status === 'failed') throw new Error(this.stream.error);
            }
            runInAction(() => {
                this.isRead = true;
                this.failure = undefined;
            });
        } catch (error) {
            runInAction(() => (this.failure = failureOf(error)));
        } finally {
            this.#isReading = false;
            this.#plan(this.#isStreaming ? STREAM_POLL_MS : POLL_MS);
        }
    }

    /** The items of a chat belong to the run of its agent, and name it. A chat that has just begun has none yet. */
    async #find(): Promise<void> {
        const { machineId, chatId } = this.place;
        const { api } = this.store;
        const items = await api.device<StreamItem[]>(machineId, 'GET', `chats/${id(chatId)}/items?latest=1`);
        const runId = items.at(-1)?.runId;
        if (!runId) return;
        const route = `runs/${id(runId)}/items`;
        const reads: Pick<Transport, 'getHistory' | 'getHistoryChanges' | 'getItems'> = {
            getHistory: (_run, before) =>
                api.device<HistoryPage>(
                    machineId,
                    'GET',
                    `${route}?history=page${before === undefined ? '' : `&before=${before}`}`
                ),
            getHistoryChanges: (_run, cursor) =>
                api.device<HistoryChanges>(
                    machineId,
                    'GET',
                    `${route}?history=changes${cursor === undefined ? '' : `&cursor=${id(cursor)}`}`
                ),
            getItems: (_target, after = 0) => api.device<StreamItem[]>(machineId, 'GET', `${route}?after=${after}`),
        };
        const stream = new RunStream(runId, reads as Transport);
        await stream.load();
        if (stream.status === 'failed') throw new Error(stream.error);
        if (this.#isOpen) runInAction(() => (this.stream = stream));
    }

    #plan(delay: number): void {
        clearTimeout(this.#timer);
        if (this.#isOpen)
            this.#timer = setTimeout(() => {
                if (document.visibilityState === 'hidden') this.#plan(POLL_MS);
                else void this.#read();
            }, delay);
    }

    /** An event of the project says that there is something new, and the chat is read for it. An app without event streams asks often instead. */
    #follow(): void {
        const open = this.store.backends.bridge?.stream;
        const { machineId, projectId } = this.place;
        if (!open || !projectId) return;
        const parser = new SseParser();
        this.#stopEvents = open(
            {
                connectionId: this.store.connectionId,
                path: this.store.api.devicePath(machineId, `events?projectId=${id(projectId)}`),
            },
            {
                onText: text => {
                    this.#isStreaming = true;
                    const runId = this.stream?.runId;
                    const isAboutIt = parser
                        .push(text)
                        .some(({ data }) => data.includes(this.place.chatId) || (runId && data.includes(runId)));
                    if (isAboutIt) this.#plan(SETTLE_MS);
                },
                onEnd: () => {
                    this.#isStreaming = false;
                    if (this.#isOpen) this.#plan(POLL_MS);
                },
            }
        );
    }

    /* -------------------------------- Answers ------------------------------- */

    /** Writes to the agent. */
    async send(text: string): Promise<void> {
        const after = this.items.at(-1)?.seq ?? 0;
        await this.command({ type: 'chat.send', chatId: this.place.chatId, text });
        runInAction(() => this.sent.push({ text, after }));
    }

    /** Sends a command to the device, and reads what came of it. Throws with the words of the refusal. */
    async command(input: CommandInput): Promise<void> {
        this.isSending = true;
        try {
            const result = await this.store.api.device<CommandResult>(this.place.machineId, 'POST', 'commands', {
                ...input,
                requestId: crypto.randomUUID(),
            });
            if (!result.ok) throw new Error(result.error.message);
            this.#plan(0);
            void this.store.ask();
        } finally {
            runInAction(() => (this.isSending = false));
        }
    }
}
