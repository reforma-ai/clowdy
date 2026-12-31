import { makeAutoObservable } from 'mobx';

import { followPreferences } from '../../stores/followedPreferences';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';

/** Reorderable sections inside the Info panel scroll area, in default top-to-bottom order. */
export const INFO_PANEL_BLOCKS = [
    'changes',
    'commands',
    'workProgress',
    'agents',
    'tasks',
    'outputs',
    'commits',
    'changedFiles',
    'lastRun',
] as const;

export type InfoPanelBlock = (typeof INFO_PANEL_BLOCKS)[number];
/** All toggleable sections inside the Info panel, including the sticky Context usage footer. */
export type InfoPanelSection = InfoPanelBlock | 'context';
/** Collapsible groups inside the Info panel body. */
export type InfoPanelGroupId = InfoPanelBlock | 'backgroundWork';

export const INFO_PANEL_SECTIONS: readonly InfoPanelSection[] = [...INFO_PANEL_BLOCKS, 'context'];
export const INFO_PANEL_GROUPS: readonly InfoPanelGroupId[] = [...INFO_PANEL_BLOCKS, 'backgroundWork'];

const ORDER_KEY = 'clowdy:info-panel-order';
const VISIBLE_KEY = 'clowdy:info-panel-visible';
const COLLAPSED_KEY = 'clowdy:info-panel-collapsed';
const TASK_OUTPUTS_KEY = 'clowdy:info-panel-task-outputs';

function normalizedOrder(value: unknown): InfoPanelBlock[] {
    const order: InfoPanelBlock[] = [];
    if (Array.isArray(value)) {
        for (const item of value) {
            const block = INFO_PANEL_BLOCKS.find(candidate => candidate === item);
            if (block && !order.includes(block)) order.push(block);
        }
        // Commits used to share the Changed files section and its saved position.
        const files = order.indexOf('changedFiles');
        if (files !== -1 && !order.includes('commits')) order.splice(files, 0, 'commits');
    }
    for (const block of INFO_PANEL_BLOCKS) {
        if (!order.includes(block)) order.push(block);
    }
    return order;
}

function defaultVisibility(): Record<InfoPanelSection, boolean> {
    return {
        changes: true,
        commands: true,
        workProgress: true,
        agents: true,
        tasks: true,
        outputs: true,
        commits: true,
        changedFiles: true,
        lastRun: false,
        context: true,
    };
}

function normalizedVisibility(value: unknown): Record<InfoPanelSection, boolean> {
    const result = defaultVisibility();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (typeof record.changedFiles === 'boolean') result.commits = record.changedFiles;
        for (const section of INFO_PANEL_SECTIONS) {
            if (typeof record[section] === 'boolean') result[section] = record[section];
        }
    }
    return result;
}

function defaultCollapsed(): Record<InfoPanelGroupId, boolean> {
    return {
        changes: false,
        commands: false,
        workProgress: false,
        agents: false,
        backgroundWork: false,
        tasks: false,
        outputs: false,
        commits: false,
        changedFiles: false,
        lastRun: false,
    };
}

function normalizedCollapsed(value: unknown): Record<InfoPanelGroupId, boolean> {
    const result = defaultCollapsed();
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        for (const group of INFO_PANEL_GROUPS) {
            if (typeof record[group] === 'boolean') result[group] = record[group];
        }
    }
    return result;
}

/** Visibility, collapsed state, and section order preferences for the chat Info panel. */
export class InfoPanelPreferences {
    order: InfoPanelBlock[];
    visible: Record<InfoPanelSection, boolean>;
    collapsed: Record<InfoPanelGroupId, boolean>;
    showTaskOutputs: boolean;
    readonly #storage: KeyValueStorage | undefined;

    constructor(storage?: KeyValueStorage) {
        this.#storage = storage;
        this.order = normalizedOrder(readStored(storage, ORDER_KEY));
        this.visible = normalizedVisibility(readStored(storage, VISIBLE_KEY));
        this.collapsed = normalizedCollapsed(readStored(storage, COLLAPSED_KEY));
        this.showTaskOutputs = readStored(storage, TASK_OUTPUTS_KEY) !== false;
        makeAutoObservable(this);
    }

    /** Takes the sections again. What is folded is a matter of this window. */
    reload(): void {
        this.order = normalizedOrder(readStored(this.#storage, ORDER_KEY));
        this.visible = normalizedVisibility(readStored(this.#storage, VISIBLE_KEY));
        this.showTaskOutputs = readStored(this.#storage, TASK_OUTPUTS_KEY) !== false;
    }

    isShown(section: InfoPanelSection): boolean {
        return this.visible[section];
    }

    setShown(section: InfoPanelSection, shown: boolean): void {
        if (this.visible[section] === shown) return;
        this.visible[section] = shown;
        writeStored(this.#storage, VISIBLE_KEY, this.visible);
    }

    isCollapsed(group: InfoPanelGroupId): boolean {
        return this.collapsed[group];
    }

    setCollapsed(group: InfoPanelGroupId, collapsed: boolean): void {
        if (this.collapsed[group] === collapsed) return;
        this.collapsed[group] = collapsed;
        writeStored(this.#storage, COLLAPSED_KEY, this.collapsed);
    }

    toggleCollapsed(group: InfoPanelGroupId): void {
        this.setCollapsed(group, !this.collapsed[group]);
    }

    setShowTaskOutputs(shown: boolean): void {
        this.showTaskOutputs = shown;
        writeStored(this.#storage, TASK_OUTPUTS_KEY, shown);
    }

    setOrder(order: readonly InfoPanelBlock[]): void {
        this.order = normalizedOrder(order);
        writeStored(this.#storage, ORDER_KEY, this.order);
    }

    reset(): void {
        this.order = [...INFO_PANEL_BLOCKS];
        this.visible = defaultVisibility();
        this.collapsed = defaultCollapsed();
        this.setShowTaskOutputs(true);
        writeStored(this.#storage, ORDER_KEY, this.order);
        writeStored(this.#storage, VISIBLE_KEY, this.visible);
        writeStored(this.#storage, COLLAPSED_KEY, this.collapsed);
    }
}

export const infoPanelPreferences = new InfoPanelPreferences(browserStorage());
followPreferences([ORDER_KEY, VISIBLE_KEY, TASK_OUTPUTS_KEY], () => infoPanelPreferences.reload());
