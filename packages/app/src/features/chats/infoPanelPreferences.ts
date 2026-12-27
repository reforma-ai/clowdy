import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** Reorderable sections inside the Info panel scroll area, in default top-to-bottom order. */
export const INFO_PANEL_BLOCKS = [
    'workspace',
    'changes',
    'workProgress',
    'tasks',
    'agents',
    'lastRun',
    'changedFiles',
    'commands',
] as const;

export type InfoPanelBlock = (typeof INFO_PANEL_BLOCKS)[number];
/** All toggleable sections inside the Info panel, including the sticky Context usage footer. */
export type InfoPanelSection = InfoPanelBlock | 'context';

export const INFO_PANEL_SECTIONS: readonly InfoPanelSection[] = [...INFO_PANEL_BLOCKS, 'context'];

const ORDER_KEY = 'clowdy:info-panel-order';
const VISIBLE_KEY = 'clowdy:info-panel-visible';

function normalizedOrder(value: unknown): InfoPanelBlock[] {
    const order: InfoPanelBlock[] = [];
    if (Array.isArray(value)) {
        for (const item of value) {
            const block = INFO_PANEL_BLOCKS.find(candidate => candidate === item);
            if (block && !order.includes(block)) order.push(block);
        }
    }
    for (const block of INFO_PANEL_BLOCKS) {
        if (!order.includes(block)) order.push(block);
    }
    return order;
}

function defaultVisibility(): Record<InfoPanelSection, boolean> {
    return {
        workspace: true,
        changes: true,
        workProgress: true,
        tasks: true,
        agents: true,
        lastRun: true,
        changedFiles: true,
        commands: true,
        context: true,
    };
}

function normalizedVisibility(value: unknown): Record<InfoPanelSection, boolean> {
    const result = defaultVisibility();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        for (const section of INFO_PANEL_SECTIONS) {
            if (typeof record[section] === 'boolean') result[section] = record[section];
        }
    }
    return result;
}

/** Visibility and section order preferences for the chat Info panel. */
export class InfoPanelPreferences {
    order: InfoPanelBlock[];
    visible: Record<InfoPanelSection, boolean>;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.order = normalizedOrder(readStored(storage, ORDER_KEY));
        this.visible = normalizedVisibility(readStored(storage, VISIBLE_KEY));
        makeAutoObservable(this);
    }

    isShown(section: InfoPanelSection): boolean {
        return this.visible[section];
    }

    setShown(section: InfoPanelSection, shown: boolean): void {
        if (this.visible[section] === shown) return;
        this.visible[section] = shown;
        writeStored(this.#storage, VISIBLE_KEY, this.visible);
    }

    setOrder(order: readonly InfoPanelBlock[]): void {
        this.order = normalizedOrder(order);
        writeStored(this.#storage, ORDER_KEY, this.order);
    }

    reset(): void {
        this.order = [...INFO_PANEL_BLOCKS];
        this.visible = defaultVisibility();
        writeStored(this.#storage, ORDER_KEY, this.order);
        writeStored(this.#storage, VISIBLE_KEY, this.visible);
    }
}

export const infoPanelPreferences = new InfoPanelPreferences(browserStorage());
