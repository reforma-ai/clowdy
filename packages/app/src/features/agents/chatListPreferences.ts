import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const FINISHED_KEY = 'clowdy:show-finished-threads';
const WORKING_SUMMARY_KEY = 'clowdy:show-working-summary';
const WORK_PROGRESS_KEY = 'clowdy:show-chat-work-progress';

/**
 * Finished threads stay out of the list until the person turns them on in the Display menu of the Agents list or in Settings > Chat, and folded chats show a
 * compact summary line for the agents working inside them until the person turns that off in either place.
 */
export class ChatListPreferences {
    showFinishedThreads = false;
    showWorkingSummary = true;
    showWorkProgress = true;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.reload();
        makeAutoObservable(this);
    }

    reload(): void {
        this.showFinishedThreads = readStored(this.#storage, FINISHED_KEY) === true;
        this.showWorkingSummary = readStored(this.#storage, WORKING_SUMMARY_KEY) !== false;
        this.showWorkProgress = readStored(this.#storage, WORK_PROGRESS_KEY) !== false;
    }

    setShowFinishedThreads(show: boolean): void {
        this.showFinishedThreads = show;
        writeStored(this.#storage, FINISHED_KEY, show);
    }

    setShowWorkingSummary(show: boolean): void {
        this.showWorkingSummary = show;
        writeStored(this.#storage, WORKING_SUMMARY_KEY, show);
    }

    setShowWorkProgress(show: boolean): void {
        this.showWorkProgress = show;
        writeStored(this.#storage, WORK_PROGRESS_KEY, show);
    }
}

export const chatListPreferences = new ChatListPreferences(browserStorage());
followPreferences([FINISHED_KEY, WORKING_SUMMARY_KEY, WORK_PROGRESS_KEY], () => chatListPreferences.reload());

/** One option of the Agents list: the Display menu and Settings > Chat both draw it from here, so each has one name and one description. */
export interface ChatListOption {
    id: 'completed' | 'active' | 'progress';
    title: string;
    description: string;
    isOn: () => boolean;
    set: (on: boolean) => void;
}

/** The options of the Agents list, in the order both places show them. */
export const CHAT_LIST_OPTIONS: readonly ChatListOption[] = [
    {
        id: 'active',
        get title() {
            return m.desktop_show_working_summary();
        },
        get description() {
            return m.desktop_shows_working_agent_counts_under_collapsed_chats();
        },
        isOn: () => chatListPreferences.showWorkingSummary,
        set: on => chatListPreferences.setShowWorkingSummary(on),
    },
    {
        id: 'completed',
        get title() {
            return m.desktop_show_completed_threads();
        },
        get description() {
            return m.desktop_keeps_finished_delegated_work_in_the_chat_list();
        },
        isOn: () => chatListPreferences.showFinishedThreads,
        set: on => chatListPreferences.setShowFinishedThreads(on),
    },
    {
        id: 'progress',
        get title() {
            return m.desktop_show_work_progress();
        },
        get description() {
            return m.desktop_shows_step_progress_on_chat_rows();
        },
        isOn: () => chatListPreferences.showWorkProgress,
        set: on => chatListPreferences.setShowWorkProgress(on),
    },
];
