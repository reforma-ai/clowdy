import { makeAutoObservable, reaction } from 'mobx';

import { browserStorage, readStored, writeStored } from '../../stores/storage';
import { SIDE_PANEL_TABS, type SidePanelTab } from '../../stores/UiStore';

import type { Chat } from '@clowdy/protocol';

interface SavedSideChats {
    tabs: string[];
    chats?: string[];
    selected?: string;
    docked?: boolean;
    width?: number;
    height?: number;
    previousPanelTab?: SidePanelTab;
}

/** The open tabs belong to the space, independently of the chat shown behind them. */
export class SideChatsStore {
    tabs: string[] = [];
    chats: string[] = [];
    selected: string | undefined;
    visible = false;
    pending = 0;
    docked = false;
    width = 480;
    height = 736;
    previousPanelTab: SidePanelTab = 'files';
    private selectionVersion = 0;

    constructor(readonly projectId: string) {
        const saved = readStored(browserStorage(), `clowdy:side-chats:${projectId}`) as SavedSideChats | undefined;
        if (saved && Array.isArray(saved.tabs)) {
            this.tabs = [...new Set(saved.tabs.filter(id => typeof id === 'string'))];
            const chats = Array.isArray(saved.chats) ? saved.chats.filter(id => typeof id === 'string') : [];
            this.chats = [...new Set([...chats, ...this.tabs])];
            this.selected = this.tabs.includes(saved.selected ?? '') ? saved.selected : this.tabs.at(-1);
            this.docked = saved.docked === true;
            if (
                saved.previousPanelTab &&
                saved.previousPanelTab !== 'sideChats' &&
                SIDE_PANEL_TABS.includes(saved.previousPanelTab)
            )
                this.previousPanelTab = saved.previousPanelTab;
            if (typeof saved.width === 'number' && Number.isFinite(saved.width))
                this.width = saved.width === 640 && saved.height === 720 ? 480 : Math.max(360, saved.width);
            if (typeof saved.height === 'number' && Number.isFinite(saved.height))
                this.height = saved.width === 640 && saved.height === 720 ? 736 : Math.max(360, saved.height);
        }
        makeAutoObservable(this);
        reaction(
            () => ({
                tabs: [...this.tabs],
                chats: [...this.chats],
                selected: this.selected,
                docked: this.docked,
                width: this.width,
                height: this.height,
                previousPanelTab: this.previousPanelTab,
            }),
            value => writeStored(browserStorage(), `clowdy:side-chats:${projectId}`, value)
        );
    }

    add(chatId: string, show = true, select = true): void {
        if (!this.chats.includes(chatId)) this.chats.push(chatId);
        if (!this.tabs.includes(chatId)) this.tabs.push(chatId);
        if (select || !this.selected) this.selected = chatId;
        if (show) this.visible = true;
    }

    start(): number {
        this.pending++;
        this.visible = true;
        return ++this.selectionVersion;
    }

    finish(): void {
        this.pending = Math.max(0, this.pending - 1);
    }

    close(chatId: string): void {
        const index = this.tabs.indexOf(chatId);
        if (index < 0) return;
        this.selectionVersion++;
        this.tabs.splice(index, 1);
        if (this.selected === chatId) this.selected = this.tabs[Math.min(index, this.tabs.length - 1)];
    }

    select(chatId: string): void {
        if (this.tabs.includes(chatId)) {
            this.selectionVersion++;
            this.selected = chatId;
        }
    }

    isCurrentSelection(version: number): boolean {
        return this.selectionVersion === version;
    }

    toggle(): void {
        this.visible = !this.visible;
    }

    setDocked(docked: boolean): void {
        this.docked = docked;
        this.visible = true;
    }

    rememberPanelTab(tab: SidePanelTab): void {
        if (tab !== 'sideChats') this.previousPanelTab = tab;
    }

    resize(width: number, height: number): void {
        this.width = Math.max(360, width);
        this.height = Math.max(360, height);
    }
}

const stores = new Map<string, SideChatsStore>();
export function sideChatsOf(projectId: string): SideChatsStore {
    let store = stores.get(projectId);
    if (!store) {
        store = new SideChatsStore(projectId);
        stores.set(projectId, store);
    }
    return store;
}

/** Include chats created before the daemon stored their side-chat identity. */
export function isSideChat(chat: Chat): boolean {
    return chat.sideChat === true || sideChatsOf(chat.projectId).chats.includes(chat.id);
}
