import * as m from '@clowdy/i18n/messages';
import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, runInAction } from 'mobx';

import { type Transport, TransportError } from '../../daemon/transport';
import { cachedBranchListing, clearBranchListing, readBranchListing } from './branchListings';
import { type PlaceFacts, placeRef } from './gitFacts';
import { stashHint, stashRefusal } from './stashWords';

import type { GitSwitchRequest, GitSwitchResult } from '@clowdy/protocol';
import type { BranchListing } from './branchChoices';

/** What the switch asks of the transport. */
export type BranchTransport = Pick<Transport, 'getGitBranches' | 'switchGitBranch'> &
    Partial<Pick<Transport, 'createGitBranch'>>;

/** Why a switch was not made: the daemon's short reason as it gave it (`Commit or discard the changes first`, `Checked out in ~/work/app`), and the line it adds under it (`3 files changed`). */
export interface SwitchFailure {
    message: string;
    hint?: string;
}

/** How a switch ended, for a caller that closes its popover on a switch that was made. `choice` is set when the daemon asks what happens to the changes in the tree first. */
export type SwitchOutcome =
    | { ok: true; result: GitSwitchResult }
    | { ok: false; failure: SwitchFailure; choice?: DirtyChoice };

/** What happens to the changes in the tree on a switch: they stay with the branch they were made on (saved as its stash), or they come along. */
export type DirtyPolicy = NonNullable<GitSwitchRequest['dirtyPolicy']>;

/** A switch the daemon held back because the tree has changes, waiting for the person to say what happens to them. Nothing has been changed yet. */
export interface DirtyChoice {
    branch: string;
    create?: GitSwitchRequest['create'];
    /** The daemon's count of the changes (`3 files changed`). */
    changes?: string;
}

/**
 * What the Changes sidebar's branch button holds of one place: the branches the popover lists (read each time it opens, since a branch changes in a terminal or by an agent), the switch that
 * is running (one at a time for the place, as the daemon runs its writes), and why the last one was refused, which stays until the person acts again. It is kept for the place as the facts are
 * (`branchSwitchOf`). **When a switch ends, win or lose, the place's facts and the folder's branch are read again** (`refresh`): the status, the changes and the Info rows come from the facts,
 * and the chats' folder chips from the folder's git; a refusal changed nothing, but a switch that timed out may have. After a failure the list is read again too, quietly, so a branch that has gone
 * is not offered a second time.
 */
export class BranchSwitch {
    /** The branches of the place, as of the last read; nothing until the first read, and after a switch (the marks of the old list would be wrong). */
    listing: BranchListing | undefined;
    /** The listing is on its way. */
    loading = false;
    /** Why the listing could not be read, when it could not. */
    listFailure: string | undefined;
    /** The branch a switch is making right now: the name that was asked for. */
    running: string | undefined;
    /** Why the last switch was refused or failed. */
    failure: SwitchFailure | undefined;
    /** A switch held back until the person says what happens to the changes in the tree (`choose`, `cancelChoice`). */
    choice: DirtyChoice | undefined;
    /** What the daemon says of a switch that was made (a `post-checkout` hook that failed, the commits a detached HEAD left on no branch): the branch changed, and this is the one thing the person is told. */
    warning: { branch: string; line: string } | undefined;
    #latest = 0;

    constructor(
        readonly facts: PlaceFacts,
        private readonly transport: BranchTransport,
        /** Asks for a new round of reads of the place's facts and of the folder's branch. */
        private readonly refresh: () => void
    ) {
        const cached = cachedBranchListing(transport, facts.key);
        this.listing = cached?.isRepository ? cached : undefined;
        makeAutoObservable<BranchSwitch, 'transport' | 'refresh'>(this, {
            facts: false,
            transport: false,
            refresh: false,
        });
    }

    /** A branch write is running, including a deletion without switch progress. */
    get busy(): boolean {
        return this.facts.switching || this.facts.creatingPullRequest;
    }

    /** Both reads inform the available starting points in the creation form. */
    get canStartCreation(): boolean {
        return this.listing !== undefined && !this.loading && !this.facts.status.loading;
    }

    /** Reads the branches of the place. An answer that comes after a newer read was started is dropped; a failed read keeps what was known and says why. */
    async load(): Promise<void> {
        const request = ++this.#latest;
        const { key } = this.facts;

        runInAction(() => {
            const cached = cachedBranchListing(this.transport, key);
            if (cached) this.listing = cached.isRepository ? cached : undefined;
            this.loading = true;
        });

        try {
            const answer = await readBranchListing(this.transport, key);

            runInAction(() => {
                if (request !== this.#latest) return;

                this.listing = answer.isRepository ? answer : undefined;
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

    /**
     * Switches the folder's checkout to a branch, or makes one (`create`) and switches to it, and says how it ended; it never rejects. One at a time: while one runs another is refused at once,
     * with nothing sent. The daemon judges everything (the tree, the runs, the name, the other worktrees); this only asks, and keeps the reason it gives.
     */
    async switchTo(
        branch: string,
        create?: GitSwitchRequest['create'],
        createOnly = false,
        dirtyPolicy?: DirtyPolicy
    ): Promise<SwitchOutcome> {
        if (this.busy) return { ok: false, failure: { message: 'A switch is running' } };

        const { key } = this.facts;

        this.#begin(createOnly ? undefined : branch);

        try {
            if (createOnly && (!create || !this.transport.createGitBranch))
                throw new Error(m.desktop_git_branch_create_unavailable());
            const result =
                createOnly && create && this.transport.createGitBranch
                    ? await this.transport.createGitBranch(key.projectId, placeRef(key), branch, create)
                    : await this.transport.switchGitBranch(key.projectId, placeRef(key), branch, create, dirtyPolicy);

            runInAction(() => {
                // The old list says the old branch is the current one.
                this.listing = undefined;
                clearBranchListing(this.transport, this.facts.key);

                if (result.warning !== undefined) this.warning = { branch, line: result.warning };
            });

            return { ok: true, result };
        } catch (error) {
            const refusal = stashRefusal(error);
            const hint = (error instanceof TransportError ? error.hint : undefined) ?? (refusal && stashHint(refusal));
            const failure: SwitchFailure = { message: errorMessage(error), ...(hint !== undefined && { hint }) };

            // A tree with changes is held back, with nothing changed, until the person says what happens to them.
            if (dirtyPolicy === undefined && !createOnly && refusal?.reason === 'dirty_choice_required') {
                const choice: DirtyChoice = {
                    branch,
                    ...(create && { create }),
                    ...(failure.hint && { changes: failure.hint }),
                };

                runInAction(() => {
                    this.choice = choice;
                });

                return { ok: false, failure, choice };
            }

            runInAction(() => {
                this.failure = failure;
            });
            void this.load();

            return { ok: false, failure };
        } finally {
            this.#end();
        }
    }

    /**
     * Runs `run`, the making of a chat that switches the place's checkout itself (`chat.create` with `{ mode: 'main', branch }`, the new chat's pill), as a switch of the place: while it
     * is on its way the place is `running` and its facts are `switching`, so the Changes sidebar's button spins and the moves to and from `origin` are off, and when it ends, however it
     * ends, the list of branches is dropped and the facts and the folder's branch are read again (`refresh`). What `run` answers is handed back as it is, and what the daemon said of a
     * refusal is the caller's to keep. Pass no branch for a deletion, whose progress belongs in its own dialog. Another branch write that is running already (the daemon runs them
     * one at a time) is the one that marks the place: `run` is simply waited for.
     */
    async around<T>(branch: string | undefined, run: () => Promise<T>): Promise<T> {
        if (this.busy) return await run();

        this.#begin(branch);

        try {
            return await run();
        } finally {
            runInAction(() => {
                this.listing = undefined;
                clearBranchListing(this.transport, this.facts.key);
            });
            this.#end();
        }
    }

    /** A branch write starts: the place is busy and what the last one said is out of date. */
    #begin(branch: string | undefined): void {
        runInAction(() => {
            this.running = branch;
            this.facts.switching = true;
            this.failure = undefined;
            this.warning = undefined;
        });
    }

    /** The switch has ended, one way or the other: the place is free, and what changed is read again. */
    #end(): void {
        runInAction(() => {
            this.running = undefined;
            this.facts.switching = false;
        });
        this.refresh();
    }

    /** Makes the switch with the chosen policy. A new branch shows progress on the confirmation button. */
    async choose(policy: DirtyPolicy): Promise<SwitchOutcome> {
        const { choice } = this;

        if (!choice) return { ok: false, failure: { message: m.desktop_branch_nothing_waiting() } };

        if (!choice.create) this.choice = undefined;

        const outcome = await this.switchTo(choice.branch, choice.create, false, policy);
        runInAction(() => {
            if (this.choice === choice) this.choice = undefined;
        });

        return outcome;
    }

    /** Drops the switch that waits for a choice: nothing was sent for it, and nothing is. */
    cancelChoice(): void {
        this.choice = undefined;
    }

    /** Clears what the last switch said, for a popover that opens again. A switch that waited for a choice is dropped with it. */
    dismiss(): void {
        this.failure = undefined;
        this.warning = undefined;
        this.choice = undefined;
    }
}

const kept = new WeakMap<PlaceFacts, BranchSwitch>();

/** What the app holds of a place's branch switch, made when it is first asked for and kept as long as the place's facts are. */
export function branchSwitchOf(facts: PlaceFacts, transport: BranchTransport, refresh: () => void): BranchSwitch {
    let model = kept.get(facts);

    if (!model) {
        model = new BranchSwitch(facts, transport, refresh);
        kept.set(facts, model);
    }

    return model;
}
