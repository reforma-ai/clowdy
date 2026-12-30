import { makeAutoObservable, observableRef } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from './storage';

import type { ChatWorkspaceChoice, FolderId } from '@clowdy/protocol';

const KEY = 'clowdy:last-chat-places';
const MAX_ENTRIES = 500;

export type LastChatWorkspace = { mode: 'main' } | { mode: 'new' } | { mode: 'existing'; path: string };

export interface LastChatPlaceEntry {
    spaceKeys: readonly string[];
    deviceKeys: readonly string[];
    folderId: FolderId | null;
    workspace: LastChatWorkspace;
}

const isKeyList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item !== '');

function normalizeWorkspace(value: unknown): LastChatWorkspace | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const candidate = value as Partial<LastChatWorkspace>;
    if (candidate.mode === 'main') return { mode: 'main' };
    if (candidate.mode === 'new') return { mode: 'new' };
    if (candidate.mode === 'existing' && typeof candidate.path === 'string' && candidate.path !== '') {
        return { mode: 'existing', path: candidate.path };
    }
    return undefined;
}

function normalizeEntries(value: unknown): LastChatPlaceEntry[] {
    if (!Array.isArray(value)) return [];
    const entries: LastChatPlaceEntry[] = [];
    for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const candidate = item as Partial<LastChatPlaceEntry>;
        if (!isKeyList(candidate.spaceKeys) || !isKeyList(candidate.deviceKeys)) continue;
        const folderId =
            candidate.folderId === null || (typeof candidate.folderId === 'string' && candidate.folderId !== '')
                ? candidate.folderId
                : null;
        const workspace = normalizeWorkspace(candidate.workspace);
        if (!workspace) continue;
        entries.push({
            spaceKeys: [...candidate.spaceKeys],
            deviceKeys: [...candidate.deviceKeys],
            folderId,
            workspace,
        });
    }
    return entries.slice(-MAX_ENTRIES);
}

/** Normalizes a chat creation workspace choice into the durable `LastChatWorkspace` form. */
export function lastChatWorkspaceOf(workspace: ChatWorkspaceChoice | null | undefined): LastChatWorkspace {
    if (workspace?.mode === 'new') return { mode: 'new' };
    if (workspace?.mode === 'existing') return { mode: 'existing', path: workspace.path };
    return { mode: 'main' };
}

/** The device, folder, and worktree choice the user last created a chat with in each Space, kept on this client. */
export class LastChatPlacesStore {
    private entries: readonly LastChatPlaceEntry[];

    constructor(private readonly storage?: KeyValueStorage) {
        this.entries = normalizeEntries(readStored(storage, KEY));
        makeAutoObservable<this, 'entries' | 'storage'>(this, { entries: observableRef, storage: false });
    }

    get(spaceKeys: readonly string[]): LastChatPlaceEntry | undefined {
        if (!spaceKeys.length) return undefined;
        return this.entries.find(item => item.spaceKeys.some(key => spaceKeys.includes(key)));
    }

    matchesDevice(entry: LastChatPlaceEntry, deviceKeys: readonly string[]): boolean {
        return entry.deviceKeys.some(key => deviceKeys.includes(key));
    }

    remember(
        spaceKeys: readonly string[],
        deviceKeys: readonly string[],
        folderId: FolderId | null,
        workspace: LastChatWorkspace
    ): void {
        if (!spaceKeys.length || !deviceKeys.length) return;
        // Another window may have written since.
        const stored = this.storage ? normalizeEntries(readStored(this.storage, KEY)) : this.entries;
        this.entries = [
            ...stored.filter(item => !item.spaceKeys.some(key => spaceKeys.includes(key))),
            {
                spaceKeys: [...spaceKeys],
                deviceKeys: [...deviceKeys],
                folderId,
                workspace,
            },
        ].slice(-MAX_ENTRIES);
        writeStored(this.storage, KEY, this.entries);
    }
}
