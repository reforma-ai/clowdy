import { makeAutoObservable, observableRef } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';
import { SIDE_PANEL_TABS } from '../../stores/UiStore';
import { isInfoPinned } from './alwaysShowInfo';

import type { SidePanelTab, UiStore } from '../../stores/UiStore';

const KEY = 'clowdy:side-panel-order';

/** Accept old or damaged preferences and append any tabs added by a later version. */
function normalized(value: unknown): SidePanelTab[] {
    const order: SidePanelTab[] = [];
    if (Array.isArray(value)) {
        for (const item of value) {
            const tab = SIDE_PANEL_TABS.find(candidate => candidate === item);
            if (tab && tab !== 'sideChats' && !order.includes(tab)) order.push(tab);
        }
    }
    if (!order.includes('info')) order.unshift('info');
    for (const tab of SIDE_PANEL_TABS) if (tab !== 'sideChats' && !order.includes(tab)) order.push(tab);
    return order;
}

/** One panel order for all projects, on every device of the person. */
export class PanelOrder {
    /** The order the person chose, with every tab in it, the hidden ones at their places. */
    private chosen: SidePanelTab[];
    /** Tabs that are not there now: the Browser tab while the built-in browser is turned off. They keep their place in the order, for when they come back. */
    private hidden: readonly SidePanelTab[] = [];
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.chosen = normalized(readStored(storage, KEY));
        makeAutoObservable<PanelOrder, 'chosen' | 'hidden'>(this, { chosen: observableRef, hidden: observableRef });
    }

    /** Takes the order kept in storage again. */
    reload(): void {
        this.chosen = normalized(readStored(this.#storage, KEY));
    }

    /** The tabs the rail shows, in its order: the hidden ones are left out, and so is their digit. */
    get order(): SidePanelTab[] {
        return this.chosen.filter(tab => !this.hidden.includes(tab));
    }

    setHidden(tabs: readonly SidePanelTab[]): void {
        if (tabs.length === this.hidden.length && tabs.every(tab => this.hidden.includes(tab))) return;

        this.hidden = tabs;
    }

    /** Saves the order of the tabs that are shown; a hidden tab stays after the tab it followed. */
    setOrder(order: readonly SidePanelTab[]): void {
        const shown = normalized(order).filter(tab => !this.hidden.includes(tab));
        const next = [...shown];

        for (const tab of this.hidden) {
            const before = this.chosen
                .slice(0, this.chosen.indexOf(tab))
                .reverse()
                .find(candidate => next.includes(candidate));

            next.splice(before === undefined ? 0 : next.indexOf(before) + 1, 0, tab);
        }

        this.chosen = next;
        writeStored(this.#storage, KEY, this.chosen);
    }

    reset(): void {
        this.chosen = normalized(SIDE_PANEL_TABS);
        writeStored(this.#storage, KEY, this.chosen);
    }
}
export const panelOrder = new PanelOrder(browserStorage());
followPreferences([KEY], () => panelOrder.reload());

/** The tabs available in the window, in the same order for the controls and swipe navigation. */
export function visiblePanelTabs(ui: UiStore): SidePanelTab[] {
    return panelOrder.order.filter(tab => ui.hasPanelTab(tab) && (tab !== 'info' || !isInfoPinned(ui)));
}
