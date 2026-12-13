import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

const FINISHED_KEY = 'clowdy:show-finished-threads';
const EXPAND_RUNNING_KEY = 'clowdy:expand-running-agents';
const SHOW_UNUSED_WORKTREES_KEY = 'clowdy:show-unused-worktrees';

/**
 * Finished threads show in every project until the person hides them in the Display menu of the Agents list or in Settings > Chat, and so do the agents that work: a
 * folded chat lists the threads and sub-agents below it that work, until the person turns that off in either place. Worktrees without chats stay out of the list until
 * the person shows them there.
 */
export class ChatListPreferences {
    showFinishedThreads: boolean;
    expandRunningAgents: boolean;
    showUnusedWorktrees: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage: KeyValueStorage | undefined) {
        this.#storage = storage;
        this.showFinishedThreads = readStored(storage, FINISHED_KEY) !== false;
        this.expandRunningAgents = readStored(storage, EXPAND_RUNNING_KEY) !== false;
        this.showUnusedWorktrees = readStored(storage, SHOW_UNUSED_WORKTREES_KEY) === true;
        makeAutoObservable(this);
    }

    setShowFinishedThreads(show: boolean): void {
        this.showFinishedThreads = show;
        writeStored(this.#storage, FINISHED_KEY, show);
    }

    setExpandRunningAgents(expand: boolean): void {
        this.expandRunningAgents = expand;
        writeStored(this.#storage, EXPAND_RUNNING_KEY, expand);
    }

    setShowUnusedWorktrees(show: boolean): void {
        this.showUnusedWorktrees = show;
        writeStored(this.#storage, SHOW_UNUSED_WORKTREES_KEY, show);
    }
}

export const chatListPreferences = new ChatListPreferences(browserStorage());

/** One option of the Agents list: the Display menu and Settings > Chat both draw it from here, so each has one name and one description. */
export interface ChatListOption {
    id: 'completed' | 'active' | 'unused';
    title: string;
    description: string;
    isOn: () => boolean;
    set: (on: boolean) => void;
}

/** The options of the Agents list, in the order both places show them. */
export const CHAT_LIST_OPTIONS: readonly ChatListOption[] = [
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
        id: 'active',
        get title() {
            return m.desktop_expand_working_threads();
        },
        get description() {
            return m.desktop_shows_ongoing_delegated_work_under_collapsed_chats();
        },
        isOn: () => chatListPreferences.expandRunningAgents,
        set: on => chatListPreferences.setExpandRunningAgents(on),
    },
    {
        id: 'unused',
        get title() {
            return m.desktop_show_unused_worktrees();
        },
        get description() {
            return m.desktop_shows_worktrees_without_chats_in_the_list();
        },
        isOn: () => chatListPreferences.showUnusedWorktrees,
        set: on => chatListPreferences.setShowUnusedWorktrees(on),
    },
];
