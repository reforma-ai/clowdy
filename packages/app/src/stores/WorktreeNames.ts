import { applyWorktreeNames, preferredWorktreeName, worktreeNamesUpdateSchema } from '@clowdy/protocol';
import { type IObservableValue, observable, runInAction } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from './storage';

import type { WorktreeName, WorktreeNamesDocument, WorktreeNamesUpdate } from '@clowdy/protocol';

interface DeviceNames {
    document: WorktreeNamesDocument;
    write: (update: WorktreeNamesUpdate) => Promise<WorktreeNamesDocument>;
    importing: boolean;
    legacy?: WorktreeNamesUpdate;
    aliasUpdates: Set<string>;
}

/** Personal worktree names from the device, with local storage for older daemons. */
export class WorktreeNames {
    readonly #scopes = new Map<string, IObservableValue<WorktreeName[]>>();
    readonly #devices = new Map<string, DeviceNames>();

    constructor(private readonly storage?: KeyValueStorage) {}

    find(scope: string, keys: readonly string[]): WorktreeName | undefined {
        const matches = this.#names(scope)
            .get()
            .filter(item => item.keys.some(key => keys.includes(key)));
        const saved = preferredWorktreeName(matches);
        return saved?.name ? saved : undefined;
    }

    sync(scope: string, document: WorktreeNamesDocument, write: DeviceNames['write'], importLegacy: boolean): void {
        const importedKey = `clowdy:worktree-names-imported:${scope}`;
        let device = this.#devices.get(scope);
        if (!device) {
            const existing =
                importLegacy && readStored(this.storage, importedKey) !== true
                    ? this.#read(scope)?.filter(
                          name => worktreeNamesUpdateSchema.shape.names.element.safeParse(name).success
                      )
                    : undefined;
            device = {
                document: { names: [], revision: -1 },
                write,
                importing: false,
                legacy: existing && existing.length ? { names: existing, import: true } : undefined,
                aliasUpdates: new Set(),
            };
            this.#devices.set(scope, device);
        }
        device.write = write;
        this.#apply(scope, device, document);

        if (device.importing || !device.legacy) return;

        device.importing = true;
        const target = device;
        void write(device.legacy)
            .then(saved => {
                if (this.#devices.get(scope) !== target) return;
                target.legacy = undefined;
                writeStored(this.storage, importedKey, true);
                this.#apply(scope, target, saved);
            })
            .catch(() => undefined)
            .finally(() => {
                target.importing = false;
            });
    }

    disconnect(scope: string): void {
        if (!this.#devices.delete(scope)) return;
        runInAction(() => this.#names(scope).set(this.#read(scope) ?? []));
    }

    /** Without a new name, remember newly discovered paths for an existing name. An empty name removes it. */
    save(scope: string, keys: readonly string[], draft?: string): Promise<void> | undefined {
        const aliasUpdate = draft === undefined;
        const aliases = [...new Set(keys)];
        const update = { names: [{ keys: aliases, name: draft?.trim() }] };
        if (aliasUpdate) {
            const current = this.#names(scope).get();
            const merged = applyWorktreeNames(current, update);
            if (merged.length === current.length && merged.every((name, index) => name === current[index])) return;
        }

        const device = this.#devices.get(scope);
        if (device) {
            const key = JSON.stringify(aliases);
            if (aliasUpdate && device.aliasUpdates.has(key)) return;
            if (aliasUpdate) device.aliasUpdates.add(key);
            return device
                .write(update)
                .then(saved => this.#apply(scope, device, saved))
                .finally(() => {
                    if (aliasUpdate) device.aliasUpdates.delete(key);
                });
        }

        const names = this.#names(scope);
        // Other windows may have saved names since this one opened.
        const current = this.#read(scope) ?? names.get();
        const matches = current.filter(item => item.keys.some(key => keys.includes(key)));
        const saved = matches[0];
        const name = draft === undefined ? saved?.name : draft.trim();
        if (
            name === undefined ||
            (name === '' && !saved) ||
            (matches.length === 1 && saved?.name === name && keys.every(key => saved.keys.includes(key)))
        ) {
            runInAction(() => names.set(current));
            return;
        }

        const next = current.filter(item => !matches.includes(item));
        if (name) next.unshift({ name, keys: [...new Set([...keys, ...matches.flatMap(item => item.keys)])] });
        writeStored(this.storage, `clowdy:worktree-names:${scope}`, next);
        runInAction(() => names.set(next));
    }

    #apply(scope: string, device: DeviceNames, document: WorktreeNamesDocument): void {
        if (this.#devices.get(scope) !== device || document.revision <= device.document.revision) return;
        device.document = document;
        const names = device.legacy ? applyWorktreeNames(document.names, device.legacy) : document.names;
        runInAction(() => this.#names(scope).set(names));
    }

    #names(scope: string): IObservableValue<WorktreeName[]> {
        let names = this.#scopes.get(scope);
        if (!names) {
            names = observable.box(this.#read(scope) ?? [], { deep: false });
            this.#scopes.set(scope, names);
        }
        return names;
    }

    #read(scope: string): WorktreeName[] | undefined {
        const stored = readStored(this.storage, `clowdy:worktree-names:${scope}`);
        return Array.isArray(stored)
            ? stored.filter(
                  item =>
                      typeof item?.name === 'string' &&
                      item.name.trim() &&
                      Array.isArray(item.keys) &&
                      item.keys.every((key: unknown) => typeof key === 'string')
              )
            : undefined;
    }
}
