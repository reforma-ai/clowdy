import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, runInAction } from 'mobx';

import { TransportError } from '../../daemon/transport';
import { type PlaceFacts, placeRef } from './gitFacts';
import { stashHint, stashRefusal } from './stashWords';

import type { GitManagedStash } from '@clowdy/protocol';
import type { GitStashDiff, Transport } from '../../daemon/transport';

/** What the stash view asks of the transport. */
export type StashTransport = Pick<
    Transport,
    | 'capabilities'
    | 'getGitStashFile'
    | 'listGitStashes'
    | 'getGitStashDiff'
    | 'saveGitStash'
    | 'restoreGitStash'
    | 'deleteGitStash'
>;

/** Why a stash action did not work: the daemon's reason, and the line that says what became of the saved changes. */
export interface StashFailure {
    message: string;
    hint?: string;
    /** The daemon's `details.reason`, when it gave one (`stash_changed`, `stash_restore_failed`). */
    reason?: string;
}

/** How a restore or a delete ended. */
export type StashOutcome = { ok: true } | { ok: false; failure: StashFailure };

/** One file of a stash and its part of the patch (`diff --git a/… b/…` up to the next file); `undefined` when the patch names no such file. */
export interface StashFile {
    path: string;
    patch: string | undefined;
}

/** Reads a path git quoted in a patch header (`"caf\303\251.txt"`): C escapes, with octal bytes read as UTF-8. */
function unquotePath(quoted: string): string {
    const bytes: number[] = [];
    const encoder = new TextEncoder();
    const named: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 };

    for (let at = 0; at < quoted.length; at++) {
        const char = quoted[at] as string;

        if (char !== '\\') {
            bytes.push(...encoder.encode(char));
            continue;
        }

        const octal = /^[0-7]{1,3}/.exec(quoted.slice(at + 1))?.[0];

        if (octal) {
            bytes.push(Number.parseInt(octal, 8));
            at += octal.length;
        } else {
            const code = named[quoted[at + 1] ?? ''];

            if (code !== undefined) {
                bytes.push(code);
                at += 1;
            } else bytes.push(92);
        }
    }

    return new TextDecoder().decode(new Uint8Array(bytes));
}

/** The path a `diff --git` line names (the same on both sides of a stash), whether git quoted it (`"b/caf\303\251.txt"`) or wrote it as it is, spaces and all. */
function headerPath(part: string): string | undefined {
    const line = part.slice(0, part.indexOf('\n') === -1 ? undefined : part.indexOf('\n'));
    const quoted = /^diff --git "a\/((?:[^"\\]|\\.)*)" "b\/((?:[^"\\]|\\.)*)"$/.exec(line);

    if (quoted?.[2] !== undefined) return unquotePath(quoted[2]);

    const plain = /^diff --git a\/(.+) b\/\1$/.exec(line);

    return plain?.[1];
}

/** Splits the patch of a stash by file, for the files the daemon listed (raw names), in its order. A patch header that git quoted is read back to the raw name. */
export function stashFiles({ files, diff }: GitStashDiff): StashFile[] {
    const parts = new Map<string, string>();

    for (const part of diff.split(/^(?=diff --git )/m)) {
        const path = headerPath(part);

        if (path !== undefined) parts.set(path, part.trimEnd());
    }

    return files.map(path => ({ path, patch: parts.get(path) }));
}

/**
 * The Clowdy-managed stashes of a place's repository: one per branch, saved when the person leaves changes on a branch they switch from. The sidebar shows the current branch's one
 * (`of`). The list is read when the sidebar appears and on every round of the place's facts (`load` from the sidebar). **After a restore or a delete, win or lose, the list and the
 * place's facts are read again** (`refresh`), so a failure never leaves the view believing a stash is gone or kept when it is not.
 */
export class BranchStashes {
    /** The stashes as of the last read; nothing until the first. */
    stashes: GitManagedStash[] | undefined;
    loading = false;
    /** Why the list could not be read, when it could not. */
    listFailure: string | undefined;
    /** The action that is running on a stash. */
    running: 'save' | 'restore' | 'delete' | undefined;
    #latest = 0;

    constructor(
        readonly facts: PlaceFacts,
        private readonly transport: StashTransport,
        /** Asks for a new round of reads of the place's facts and of the folder's branch. */
        private readonly refresh: () => void
    ) {
        makeAutoObservable<BranchStashes, 'transport' | 'refresh'>(this, {
            facts: false,
            transport: false,
            refresh: false,
        });
    }

    /** The stash of a branch, as of the last read. */
    of(branch: string | undefined): GitManagedStash | undefined {
        return branch === undefined ? undefined : this.stashes?.find(stash => stash.branch === branch);
    }

    get saveHead() {
        const status = this.facts.status.value;
        if (
            this.transport.capabilities?.gitStashSave === false ||
            status?.isRepository !== true ||
            status.head.kind !== 'branch' ||
            status.head.commit.length !== 40 ||
            status.entries.length === 0 ||
            status.merging ||
            status.rebasing
        )
            return undefined;

        return status.head;
    }

    get canSave() {
        const head = this.saveHead;
        return !!head && !this.of(head.name) && !this.loading && !this.running && !this.facts.switching;
    }

    get canSaveSelection() {
        return this.canSave && this.transport.capabilities?.gitStashSelection !== false;
    }

    /** Reads the list. An answer that comes after a newer read was started is dropped; a failed read keeps what was known. */
    async load(): Promise<void> {
        const request = ++this.#latest;
        const { key } = this.facts;

        this.loading = true;

        try {
            const stashes = await this.transport.listGitStashes(key.projectId, placeRef(key));

            runInAction(() => {
                if (request !== this.#latest) return;

                this.stashes = stashes;
                this.listFailure = undefined;
            });
        } catch (error) {
            runInAction(() => {
                if (request === this.#latest) this.listFailure = errorMessage(error);
            });
        } finally {
            runInAction(() => {
                if (request === this.#latest) this.loading = false;
            });
        }
    }

    /** The saved file list. Rejects as the transport does; text is requested per selected file. */
    diff(stash: GitManagedStash): Promise<GitStashDiff> {
        const { key } = this.facts;

        return this.transport.getGitStashDiff(key.projectId, placeRef(key), stash);
    }

    file(stash: GitManagedStash, path: string) {
        const { key } = this.facts;
        return this.transport.getGitStashFile(key.projectId, placeRef(key), stash, path);
    }

    save(branch: string, commit: string, paths?: readonly string[]): Promise<StashOutcome> {
        const { key } = this.facts;
        return this.#act('save', async () => {
            const saved = await this.transport.saveGitStash(key.projectId, {
                ...placeRef(key),
                branch,
                commit,
                ...(paths && { paths: [...paths] }),
            });
            runInAction(() => {
                this.#latest++;
                this.stashes = [...(this.stashes ?? []).filter(stash => stash.branch !== branch), saved];
            });
        });
    }

    /** Applies the stash to the place and removes it when that worked. */
    restore(stash: GitManagedStash): Promise<StashOutcome> {
        const { key } = this.facts;

        return this.#act('restore', () => this.transport.restoreGitStash(key.projectId, placeRef(key), stash));
    }

    /** Deletes the stash; the working files stay as they are. */
    remove(stash: GitManagedStash): Promise<StashOutcome> {
        const { key } = this.facts;

        return this.#act('delete', () => this.transport.deleteGitStash(key.projectId, placeRef(key), stash));
    }

    /** Runs one action at a time, never while the branch is being changed, and reads everything again when it ends. */
    async #act(action: NonNullable<BranchStashes['running']>, run: () => Promise<void>): Promise<StashOutcome> {
        if (this.running !== undefined || this.facts.switching)
            return { ok: false, failure: { message: 'A branch operation is running' } };

        this.running = action;

        try {
            await run();

            return { ok: true };
        } catch (error) {
            const refusal = stashRefusal(error);
            const hint = (error instanceof TransportError ? error.hint : undefined) ?? (refusal && stashHint(refusal));

            return {
                ok: false,
                failure: {
                    message: errorMessage(error),
                    ...(hint !== undefined && { hint }),
                    ...(refusal && { reason: refusal.reason }),
                },
            };
        } finally {
            this.refresh();
            await this.load();
            runInAction(() => {
                this.running = undefined;
            });
        }
    }
}

const kept = new WeakMap<PlaceFacts, BranchStashes>();

/** What the app holds of a place's stashes, made when it is first asked for and kept as long as the place's facts are. */
export function branchStashesOf(facts: PlaceFacts, transport: StashTransport, refresh: () => void): BranchStashes {
    let model = kept.get(facts);

    if (!model) {
        model = new BranchStashes(facts, transport, refresh);
        kept.set(facts, model);
    }

    return model;
}
