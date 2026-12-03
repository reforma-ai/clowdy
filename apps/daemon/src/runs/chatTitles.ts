import { titleFrom } from '../domain/chats';
import { errorMessage } from '../errors';
import { chatTitlePrompt, cleanChatTitle } from '../providers/chatTitle';
import { GenerateFailure } from '../providers/generate';
import { chatOf, nameChat, unnamedMessage } from './titles';

import type { Run } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { TextGeneration } from '../providers/generate';
import type { Store } from '../store';

export interface ChatTitlesDeps {
    store: Store;
    agents: Pick<AgentRegistry, 'chatTitleProvider'>;
    generation: Pick<TextGeneration, 'run'>;
}

/**
 * Names a chat by the provider the person chose (`agents.setChatTitleProvider`) when the chat's first turn is over and the chat still has the first words of its first message for a name:
 * the agent's own title, if it gave one that was taken (`sessionTitle`), has named the chat by then, and so has the person, or a task. It runs once per chat, in the background, the same way
 * for every agent: one that never sends a title gets its chat's title at the end of the first turn, one that does gets the whole turn and the few seconds its title may take after it. The writer is given the person's first message and nothing else (`chatTitlePrompt`), in a run with no tools and no
 * session (`TextGeneration`). A failure of any kind, or an answer with no words, leaves the first words, with one warning that never says what the message was. A name the chat got
 * meanwhile is never replaced (`nameChat`).
 */
export class ChatTitles {
    readonly #deps: ChatTitlesDeps;
    readonly #stopper = new AbortController();
    /** The chats a title was asked for since the daemon started: a chat is asked about once, whatever came of it. */
    readonly #asked = new Set<string>();

    constructor(deps: ChatTitlesDeps) {
        this.#deps = deps;
    }

    /** Ends the runs that are going on, and refuses new ones. */
    stop(): void {
        this.#stopper.abort();
    }

    /** The turn of the chat's orchestrator is over, and so is the agent's wait for a title of its own, and none was taken: starts the title the person's chosen provider writes. Never waits for the writer, and never throws. */
    settled(run: Run): void {
        try {
            this.#start(run);
        } catch (error) {
            console.warn(`[clowdy] a chat title was not started: ${errorMessage(error)}`);
        }
    }

    #start(run: Run): void {
        const { store, agents, generation } = this.#deps;
        const chat = chatOf(store, run);
        const writer = agents.chatTitleProvider();

        if (!chat || !writer || this.#asked.has(chat.id) || this.#stopper.signal.aborted) {
            return;
        }

        const first = unnamedMessage(store, run, chat);
        const text = first?.text.trim() ?? '';
        const files = first?.attachments?.map(file => file.name) ?? [];

        // Only what a person wrote starts a title: a thread's brief or a worker's prompt is somebody else's text and has its own name.
        if (!first || first.from || (text === '' && files.length === 0)) {
            return;
        }

        this.#asked.add(chat.id);
        void generation
            .run(writer, chatTitlePrompt(text, files), { signal: this.#stopper.signal, kind: 'chatTitle' })
            .then(answer => {
                const title = cleanChatTitle(answer);

                // The length of any chat title.
                if (title) nameChat(store, run, titleFrom(title));
            })
            .catch(error => {
                if (this.#stopper.signal.aborted) return;

                // What the writer was given, and what it printed, are never in the line.
                console.warn(
                    `[clowdy] ${writer} did not write a chat title (${error instanceof GenerateFailure ? error.reason : 'failed'}${error instanceof GenerateFailure && error.hint ? `, ${error.hint}` : ''}): the first words stay`
                );
            });
    }
}
