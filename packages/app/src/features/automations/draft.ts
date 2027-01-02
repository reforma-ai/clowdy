import { validateAutomationDocument } from '@clowdy/protocol';
import { compareStructural, makeAutoObservable, observableRef, runInAction } from 'mobx';

import { type AutomationError, type AutomationsFailure, failureOf } from './automationsApi';
import { dependentsOf, itemAt, stepIdOf } from './flowEdit';
import { warningText } from './text';

import type { AutomationDetail, AutomationDocument, AutomationValidationIssue } from '@clowdy/protocol';
import type { AutomationsStore } from './AutomationsStore';
import type { Added } from './flowEdit';
import type { TemplateAsks } from './templates';

/** Names of devices, folders and roles are checked by Cloud, this long after the last change. */
const CHECK_DELAY_MS = 600;

/** Something is not filled in yet. It is no news while the person is still at it, so it waits for Save. */
const UNFINISHED = new Set(['required', 'empty', 'no_conditions']);

/** What the side of the editor shows: the triggers, the settings of the whole automation, or a step by its ID. */
export type EditorSelection = { on: 'triggers' } | { on: 'settings' } | { on: 'step'; stepId: string } | null;

/** One automation being edited: the document as the person has it now, over the version they opened. */
export class AutomationDraft {
    document: AutomationDocument;
    /** What the document is an edit of. Absent for an automation that was never saved. */
    base: AutomationDetail | undefined;
    selection: EditorSelection = null;
    /** What Cloud said about the document on its last check, with the document it was about. */
    checked:
        | { document: AutomationDocument; problems: AutomationValidationIssue[]; warnings: AutomationValidationIssue[] }
        | undefined;
    /** Save was pressed while something was not filled in. */
    showsUnfinished = false;
    isSaving = false;
    /** Somebody saved first. Their version, for the person to look at before they decide. */
    newer: AutomationDetail | undefined;
    failure: AutomationsFailure | undefined;
    /** Its page is open. */
    isOnScreen = false;
    /** What a new automation began as. */
    readonly #initial: AutomationDocument;
    #timer: ReturnType<typeof setTimeout> | undefined;
    /** The same Save tried again makes no second version. */
    #attempt: { document: AutomationDocument; key: string } | undefined;
    /** A save that got no answer. Cloud may have it. */
    #lost: { document: AutomationDocument; key: string } | undefined;
    #saving: Promise<AutomationDetail | undefined> | undefined;

    constructor(
        private readonly store: AutomationsStore,
        document: AutomationDocument,
        base?: AutomationDetail,
        /** What a ready automation leaves to the person. */
        readonly asks?: TemplateAsks
    ) {
        this.document = document;
        this.#initial = document;
        this.base = base;
        makeAutoObservable<AutomationDraft, 'store'>(this, {
            store: false,
            isOnScreen: false,
            asks: false,
            document: observableRef,
            base: observableRef,
            checked: observableRef,
            newer: observableRef,
            selection: observableRef,
            failure: observableRef,
        });
    }

    get isNew(): boolean {
        return this.base === undefined;
    }

    get isChanged(): boolean {
        return this.base === undefined || !compareStructural(this.document, this.base.document);
    }

    /** There is work of the person in it to lose. A ready automation nobody touched has none. */
    get isTouched(): boolean {
        return this.base ? this.isChanged : !compareStructural(this.document, this.#initial);
    }

    /** Everything that is wrong with the document, as the validator and the last check of Cloud say. */
    get allProblems(): AutomationValidationIssue[] {
        const own = [
            ...this.#unlabelled,
            ...validateAutomationDocument(this.document, { requireDevice: true, requireFolder: this.asks?.folder })
                .errors,
        ];
        const known = new Set(own.map(({ path }) => path));
        const fromCloud =
            this.checked?.document === this.document
                ? this.checked.problems
                : this.isChanged
                  ? []
                  : (this.base?.problems ?? []);
        return [...own, ...fromCloud.filter(({ path }) => !known.has(path))];
    }

    /** Starts from a task that do not say which tasks are for a ready automation. */
    get #unlabelled(): AutomationValidationIssue[] {
        if (!this.asks?.label) return [];
        return this.document.triggers.flatMap((trigger, index) =>
            trigger.type === 'task' && !trigger.when.labels?.length
                ? [{ path: `triggers[${index}].when.labels`, code: 'required', message: 'Choose a label' }]
                : []
        );
    }

    /** What only the person can fill in, and has not yet. */
    get toFillIn(): AutomationValidationIssue[] {
        return this.asks ? this.allProblems.filter(({ code }) => UNFINISHED.has(code)) : [];
    }

    /** What is shown now: fields that are still empty wait until Save. */
    get problems(): AutomationValidationIssue[] {
        return this.showsUnfinished || !this.isChanged
            ? this.allProblems
            : this.allProblems.filter(({ code }) => !UNFINISHED.has(code));
    }

    /** What may not work out as the document is, and stops no save. Only Cloud can say. */
    warningAt(path: string): AutomationValidationIssue | undefined {
        const warnings =
            this.checked?.document === this.document
                ? this.checked.warnings
                : this.isChanged
                  ? []
                  : (this.base?.warnings ?? []);
        return warnings.find(warning => warning.path === path && warningText(warning) !== undefined);
    }

    /** The problem of one field, by its path in the document. */
    problemAt(path: string): AutomationValidationIssue | undefined {
        return this.problems.find(problem => problem.path === path);
    }

    /** The problems of a step or a part of the document, its fields included. */
    problemsUnder(path: string): AutomationValidationIssue[] {
        return this.problems.filter(
            problem =>
                problem.path === path || problem.path.startsWith(`${path}.`) || problem.path.startsWith(`${path}[`)
        );
    }

    change(document: AutomationDocument): void {
        if (document === this.document) return;
        this.document = document;
        this.failure = undefined;
        if (!this.isChanged) this.showsUnfinished = false;
        clearTimeout(this.#timer);
        if (this.store.isAdmin) this.#timer = setTimeout(() => void this.check(), CHECK_DELAY_MS);
    }

    /** Takes a document with a new step, and opens the step. */
    add({ document, stepId }: Added): void {
        this.change(document);
        this.selection = { on: 'step', stepId };
    }

    select(selection: EditorSelection): void {
        this.selection = selection;
    }

    /** A step that is gone is not open any more. */
    removeStepAt(path: string, next: AutomationDocument): void {
        const item = itemAt(this.document, path);
        if (item && !('parallel' in item) && this.selection?.on === 'step' && this.selection.stepId === stepIdOf(item))
            this.selection = null;
        this.change(next);
    }

    /** How many steps name this one, to say before it is removed. */
    dependents(stepId: string): number {
        return dependentsOf(this.document, stepId).length;
    }

    async check(): Promise<void> {
        const { document } = this;
        try {
            const { problems, warnings } = await this.store.api.check(document, this.base?.id);
            if (document === this.document) runInAction(() => (this.checked = { document, problems, warnings }));
        } catch {
            // Save checks the same and says what went wrong.
        }
    }

    /** Saves the document as the next version, and answers with it. Nothing is kept when something is wrong or somebody saved first. */
    save(): Promise<AutomationDetail | undefined> {
        this.#saving ??= this.#save().finally(() => (this.#saving = undefined));
        return this.#saving;
    }

    /** When the save that is on its way is over. */
    async settled(): Promise<void> {
        await this.#saving;
    }

    async #save(): Promise<AutomationDetail | undefined> {
        this.failure = undefined;
        if (this.allProblems.length > 0) {
            this.showsUnfinished = true;
            return undefined;
        }
        const { document } = this;
        this.isSaving = true;
        let { base } = this;
        try {
            // A new automation whose answer was lost may be in Cloud under this name. The same request again tells, and then the rest is a change of it.
            if (!base && this.#lost && this.#lost.document !== document) {
                base = await this.#findLost(this.#lost);
                this.#lost = undefined;
            }
            if (this.#attempt?.document !== document) this.#attempt = { document, key: crypto.randomUUID() };
            const { key } = this.#attempt;
            const saved = base
                ? await this.store.api.save(base.id, { document }, base.version, key)
                : await this.store.api.create(document, key);
            runInAction(() => {
                this.#attempt = this.#lost = undefined;
                this.store.putAutomation(saved);
                this.base = saved;
                // What was typed while Cloud answered is the next edit.
                if (this.document === document) this.document = saved.document;
                this.showsUnfinished = false;
                this.newer = undefined;
                this.checked = undefined;
                // Somebody may have saved again before this answer came.
                const current = this.store.details.get(saved.id)?.value;
                if (current) this.#take(current);
            });
            return saved;
        } catch (error) {
            const refusal = error as AutomationError;
            if (base && refusal.status === 409 && (await this.#findNewer(base, refusal))) {
                if (this.newer) return undefined;
                // The newer version was this person's own, whose answer was lost. What they typed since is saved over it.
                return this.isChanged ? this.#save() : this.base;
            }
            runInAction(() => {
                if (failureOf(error).kind === 'away') this.#lost ??= this.#attempt;
                if (refusal.problems.length > 0) {
                    this.checked = { document, problems: [...refusal.problems], warnings: [] };
                    this.showsUnfinished = true;
                } else this.failure = failureOf(error);
            });
            return undefined;
        } finally {
            runInAction(() => (this.isSaving = false));
        }
    }

    /** What became of a new automation whose answer was lost. Nothing when Cloud does not have it and refuses it now. */
    async #findLost({ document, key }: { document: AutomationDocument; key: string }) {
        try {
            const found = await this.store.api.create(document, key);
            runInAction(() => (this.base = found));
            return found;
        } catch (error) {
            if (failureOf(error).kind === 'away') throw error;
            return undefined;
        }
    }

    /** Somebody saved first. An older app does not pass the reason on, so the version itself tells. */
    async #findNewer(base: AutomationDetail, refusal: AutomationError): Promise<boolean> {
        if (refusal.reason && refusal.reason !== 'newer_version') return false;
        try {
            const current = await this.store.api.read(base.id);
            if (current.version <= base.version) return false;
            runInAction(() => {
                this.store.putAutomation(current);
                this.#take(current);
            });
            return true;
        } catch {
            return false;
        }
    }

    /** Takes what Cloud has now while there is nothing of the person's to lose, and else says that somebody saved. */
    follow(current: AutomationDetail): void {
        if (!this.isSaving) this.#take(current);
    }

    #take(current: AutomationDetail): void {
        if (!this.base || current.id !== this.base.id || current.version < this.base.version) return;
        // The person's own save, whose answer never came.
        const isOwn = [this.document, this.#lost?.document].some(
            document => document && compareStructural(document, current.document)
        );
        if (isOwn && current.version > this.base.version) {
            if (compareStructural(this.document, current.document)) this.document = current.document;
            this.base = current;
            this.newer = undefined;
            this.failure = undefined;
            this.#attempt = this.#lost = undefined;
        } else if (!this.isChanged || current.version === this.base.version) {
            const isSame = !this.isChanged;
            this.base = current;
            if (isSame) this.document = current.document;
        } else this.newer = current;
    }

    /** Drops the person's changes for the version of the other one. */
    takeNewer(): void {
        if (!this.newer) return;
        this.base = this.newer;
        this.document = this.newer.document;
        this.newer = undefined;
        this.checked = undefined;
        this.showsUnfinished = false;
        if (this.selection?.on === 'step') this.selection = null;
    }

    /** Keeps the person's document, as the version after the newer one. They have seen it, so the next Save may go over it. */
    keepMine(): void {
        if (!this.newer) return;
        this.base = this.newer;
        this.newer = undefined;
        clearTimeout(this.#timer);
        void this.check();
    }

    /** Back to the version that is saved. */
    reset(): void {
        if (!this.base) return;
        this.document = this.base.document;
        this.checked = undefined;
        this.showsUnfinished = false;
        this.failure = undefined;
        this.selection = null;
    }

    dispose(): void {
        clearTimeout(this.#timer);
    }
}
