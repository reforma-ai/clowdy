import { type IObservableValue, observable, runInAction } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from './storage';

interface SavedName {
    name: string;
    keys: string[];
}

/** Local sidebar names, scoped by Space and machine. Each name keeps all known paths to its worktree. */
export class WorktreeNames {
    readonly #scopes = new Map<string, IObservableValue<SavedName[]>>();

    constructor(private readonly storage?: KeyValueStorage) {}

    find(scope: string, keys: readonly string[]): SavedName | undefined {
        return this.#names(scope)
            .get()
            .find(item => item.keys.some(key => keys.includes(key)));
    }

    /** Without a new name, remember newly discovered paths for an existing name. An empty name removes it. */
    save(scope: string, keys: readonly string[], draft?: string): void {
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

    #names(scope: string): IObservableValue<SavedName[]> {
        let names = this.#scopes.get(scope);
        if (!names) {
            names = observable.box(this.#read(scope) ?? [], { deep: false });
            this.#scopes.set(scope, names);
        }
        return names;
    }

    #read(scope: string): SavedName[] | undefined {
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
