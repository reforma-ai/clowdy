import { AUTOMATIONS_POLL_MS, isTerminalAutomationRunState } from '@clowdy/protocol';
import { makeAutoObservable, observable, observableRef, runInAction } from 'mobx';

import { readConnectedServices } from '../backends/backendActions';
import { AutomationsApi, type AutomationsFailure, failureOf } from './automationsApi';
import { AutomationDraft } from './draft';
import { type TaskChoices, taskChoicesOf } from './taskChoices';

import type {
    AutomationDetail,
    AutomationListItem,
    AutomationRunDetail,
    AutomationRunFilter,
    AutomationRunListItem,
    AutomationsRevision,
    BackendTaskLabel,
    IntegrationFound,
    IntegrationsList,
} from '@clowdy/protocol';
import type { RootStore } from '../../stores';
import type { Backends } from '../backends/backendsStore';
import type { UnusedAnswer } from './answers';

/** `device.online` of a run changes without a revision, so active runs and the run on the screen are read again this often. */
const ONLINE_POLL_MS = 30_000;
const PAGE = 50;
const MAX_PAGE = 100;
/** The page of a task shows this many of its runs before the person asks for the rest. */
const TASK_RUNS = 3;

export type LoadState = 'loading' | 'ready' | 'failed';

/**
 * Lets no old answer stand over a newer one. An answer counts from the moment it was asked for: what was asked before the last one shown, or before an action answered,
 * is dropped.
 */
class AnswersInOrder {
    #asked = 0;
    #shown = 0;
    #acted = 0;

    /** An action answered with the newest state. */
    act(): void {
        this.#acted = this.#shown = ++this.#asked;
    }

    async read<T>(ask: () => Promise<T>, show: (answer: T) => void): Promise<void> {
        for (;;) {
            const turn = ++this.#asked;
            const answer = await ask();
            if (turn > this.#shown) {
                this.#shown = turn;
                show(answer);
                return;
            }
            // A later read is on the screen. After an action nothing newer was read yet, and what somebody else did may be missing.
            if (this.#shown !== this.#acted) return;
        }
    }
}

/** One list of runs with its pages: those that are active, or a part of the history. */
export class RunsList {
    runs: AutomationRunListItem[] = [];
    state: LoadState = 'loading';
    failure: AutomationsFailure | undefined;
    isLoadingMore = false;
    private nextCursor: string | null = null;
    #reads = 0;

    constructor(
        private readonly api: AutomationsApi,
        readonly query: { automation?: string; task?: string; filter?: AutomationRunFilter },
        private readonly firstPage = PAGE
    ) {
        makeAutoObservable<RunsList, 'api' | 'firstPage'>(this, {
            api: false,
            query: false,
            firstPage: false,
            runs: observableRef,
        });
    }

    get hasMore(): boolean {
        return this.nextCursor !== null;
    }

    /** Reads everything that is shown again, so a run that moved to the other list leaves this one. */
    async read(): Promise<void> {
        const turn = ++this.#reads;
        const wanted = Math.max(this.firstPage, this.runs.length);
        try {
            const runs: AutomationRunListItem[] = [];
            let cursor: string | null = null;
            do {
                const page = await this.api.runs({
                    ...this.query,
                    limit: Math.min(MAX_PAGE, wanted - runs.length),
                    ...(cursor && { cursor }),
                });
                runs.push(...page.runs);
                cursor = page.nextCursor;
            } while (cursor && runs.length < wanted);
            if (turn !== this.#reads) return;
            runInAction(() => {
                this.runs = runs;
                this.nextCursor = cursor;
                this.state = 'ready';
                this.failure = undefined;
            });
        } catch (error) {
            if (turn !== this.#reads) return;
            runInAction(() => {
                this.failure = failureOf(error);
                if (this.state === 'loading') this.state = 'failed';
            });
        }
    }

    async loadMore(): Promise<void> {
        if (this.isLoadingMore || !this.nextCursor) return;
        const turn = this.#reads;
        this.isLoadingMore = true;
        try {
            const page = await this.api.runs({ ...this.query, limit: PAGE, cursor: this.nextCursor });
            // A read of the whole list that went out meanwhile asked for fewer runs, and its answer wins.
            if (turn !== this.#reads) return;
            runInAction(() => {
                const known = new Set(this.runs.map(run => run.id));
                this.runs = [...this.runs, ...page.runs.filter(run => !known.has(run.id))];
                this.nextCursor = page.nextCursor;
            });
        } catch (error) {
            runInAction(() => (this.failure = failureOf(error)));
        } finally {
            runInAction(() => (this.isLoadingMore = false));
        }
    }

    put(run: AutomationRunListItem): void {
        if (this.runs.some(({ id }) => id === run.id))
            this.runs = this.runs.map(item => (item.id === run.id && item.revision <= run.revision ? run : item));
    }
}

/** Something read by its ID, kept while the window lives. */
interface Entry<T> {
    value?: T;
    failure?: AutomationsFailure;
}

/** What a page that is open wants kept fresh. */
interface Interest {
    /** Only the numbers for the button, or the lists and whatever is open. */
    level: 'numbers' | 'section';
}

/** The automations of one Space and their runs, as Cloud has them, kept current while somebody looks. */
export class AutomationsStore {
    readonly api: AutomationsApi;
    revision: AutomationsRevision | undefined;
    automations: AutomationListItem[] = [];
    listState: LoadState = 'loading';
    listFailure: AutomationsFailure | undefined;
    /** What the conditions of a start can name, and the tasks a run can be about. */
    taskChoices: Entry<TaskChoices> = {};
    /** The services whose events can start an automation. Absent until they are read. */
    services: IntegrationsList | undefined;
    /** The latest question about the revision got no answer. */
    isAway = false;
    readonly details = observable.map<string, Entry<AutomationDetail>>({}, { deep: false });
    readonly runDetails = observable.map<string, Entry<AutomationRunDetail>>({}, { deep: false });
    /** By run. */
    readonly unusedAnswers = observable.map<string, UnusedAnswer>({}, { deep: false });
    /** What was typed in an answer that was sent, by question. The device can still have taken another one. */
    readonly sentAnswers = new Map<string, string>();
    /** The question each run asked when the person looked at it last. What they typed may be for one that is over when they come back. */
    readonly seenQuestions = new Map<string, string>();
    readonly #runLists = new Map<string, RunsList>();
    /** What a person changed and did not save, by automation, or by the ready automation of a new one. It outlives its page until they say what to do with it. */
    readonly drafts = new Map<string, AutomationDraft>();
    readonly #interests = new Set<Interest>();
    /** The lists and the objects on the screen, by how many parts of it show them. */
    readonly #open = new Map<
        string,
        { count: number; read: () => Promise<void>; of: 'automations' | 'runs'; hasFailed: () => boolean }
    >();
    #timer: ReturnType<typeof setTimeout> | undefined;
    #onlineAt = 0;
    #isAsking = false;
    #choices: Promise<unknown> | undefined;
    #services: Promise<unknown> | undefined;
    readonly #listAnswers = new AnswersInOrder();
    readonly #answers = new Map<string, AnswersInOrder>();
    /** How far the clock of Cloud is ahead of the one here. */
    #clockAhead = 0;
    /** The keys of starts that got no answer, so that the same start tried again is not a second one. */
    readonly #openKeys = new Map<string, string>();

    constructor(
        readonly backends: Backends,
        readonly connectionId: string,
        readonly spaceId: string,
        /** The Spaces of Cloud load after the window, so the Organization is asked for each time. */
        private readonly readTeamId: () => string | undefined
    ) {
        this.api = new AutomationsApi(backends, connectionId, spaceId);
        makeAutoObservable<AutomationsStore, 'readTeamId'>(this, {
            api: false,
            backends: false,
            connectionId: false,
            spaceId: false,
            readTeamId: false,
            drafts: false,
            sentAnswers: false,
            seenQuestions: false,
            unsaved: false,
            holds: false,
            draftOf: false,
            runsOf: false,
            automations: observableRef,
            taskChoices: observableRef,
            services: observableRef,
            revision: observableRef,
        });
    }

    get teamId(): string | undefined {
        return this.readTeamId();
    }

    /** An administrator of the Organization edits, confirms, switches and deletes. Everyone in the Space runs, cancels and retries. */
    get isAdmin(): boolean {
        return (
            this.backends.directories.get(this.connectionId)?.teams.find(team => team.id === this.teamId)?.role ===
            'admin'
        );
    }

    get myUserId(): string | undefined {
        return this.backends.connections.find(connection => connection.id === this.connectionId)?.user?.id;
    }

    /** The time in Cloud, as its last answer had it. */
    now(): number {
        return Date.now() + this.#clockAhead;
    }

    /** Does something once however often it is tried: the key stays until Cloud answers, also with a refusal. */
    async once<T>(what: string, work: (key: string) => Promise<T>): Promise<T> {
        const key = this.#openKeys.get(what) ?? crypto.randomUUID();
        this.#openKeys.set(what, key);
        try {
            const done = await work(key);
            this.#openKeys.delete(what);
            return done;
        } catch (error) {
            if (failureOf(error).kind !== 'away') this.#openKeys.delete(what);
            throw error;
        }
    }

    get waitingRuns(): number {
        return this.revision?.waitingRuns ?? 0;
    }

    automation(id: string): AutomationListItem | undefined {
        return this.details.get(id)?.value ?? this.automations.find(item => item.id === id);
    }

    runsOf(filter: AutomationRunFilter, automation?: string): RunsList {
        const key = `${filter}:${automation ?? ''}`;
        let list = this.#runLists.get(key);
        if (!list) {
            list = new RunsList(this.api, { filter, ...(automation && { automation }) });
            this.#runLists.set(key, list);
        }
        return list;
    }

    /** The runs about a task, the newest first. */
    runsOfTask(task: string): RunsList {
        const key = `task:${task}`;
        let list = this.#runLists.get(key);
        if (!list) {
            list = new RunsList(this.api, { task }, TASK_RUNS);
            this.#runLists.set(key, list);
        }
        return list;
    }

    async readTaskChoices(): Promise<void> {
        this.#choices ??= Promise.all([this.api.board(), this.api.assignees()])
            .then(
                ([board, assignees]) =>
                    runInAction(() => (this.taskChoices = { value: taskChoicesOf(board, assignees) })),
                error =>
                    runInAction(() => (this.taskChoices = { value: this.taskChoices.value, failure: failureOf(error) }))
            )
            .finally(() => (this.#choices = undefined));
        await this.#choices;
    }

    /** What is known stays when this fails: a form shows what the document says without it. */
    async readServices(): Promise<void> {
        const { teamId } = this;
        const connection = this.backends.connections.find(({ id }) => id === this.connectionId);
        if (!teamId || !connection) return;
        this.#services ??= readConnectedServices(this.backends, connection, teamId)
            .then(
                services => runInAction(() => (this.services = services)),
                () => undefined
            )
            .finally(() => (this.#services = undefined));
        await this.#services;
    }

    /** People of a connected service by their name there. For administrators. */
    async findPeople(connection: string, text: string): Promise<IntegrationFound[]> {
        const { found } = await this.backends.request<{ found: IntegrationFound[] }>(
            this.connectionId,
            'GET',
            `/v1/organizations/${encodeURIComponent(this.teamId ?? '')}/integrations/${encodeURIComponent(connection)}/find?${new URLSearchParams({ for: 'people', text })}`
        );
        return found;
    }

    /** Makes a label on the board of the Space, and answers when the conditions can name it. */
    async createLabel(name: string): Promise<BackendTaskLabel> {
        const label = await this.once(`label:${name}`, key => this.api.createLabel(name, key));
        // A read that is on its way may have been asked for before the label was there.
        await this.#choices;
        await this.readTaskChoices();
        return label;
    }

    /* ----------------------------- Kept current ----------------------------- */

    /** Keeps the numbers of the button current, or the whole section. Returns the way to stop. */
    watch(level: Interest['level']): () => void {
        const interest = { level };
        this.#interests.add(interest);
        if (level === 'section') void this.readList();
        this.#schedule(0);
        return () => {
            this.#interests.delete(interest);
            if (this.#interests.size === 0) this.#stop();
        };
    }

    /** Reads what a page shows now, and again when its revision moves. */
    #follow(
        key: string,
        of: 'automations' | 'runs',
        read: () => Promise<void>,
        failure: () => AutomationsFailure | undefined
    ): () => void {
        // What is gone stays gone until the numbers say otherwise.
        const hasFailed = () => (failure()?.kind ?? 'no_access') !== 'no_access';
        const entry = this.#open.get(key) ?? { count: 0, read, of, hasFailed };
        entry.count++;
        this.#open.set(key, entry);
        void read();
        return () => {
            entry.count--;
            if (entry.count === 0) this.#open.delete(key);
        };
    }

    followRuns(list: RunsList): () => void {
        return this.#follow(
            `runs:${list.query.filter}:${list.query.automation ?? ''}:${list.query.task ?? ''}`,
            'runs',
            () => list.read(),
            () => list.failure
        );
    }

    followAutomation(id: string): () => void {
        return this.#follow(
            `automation:${id}`,
            'automations',
            () => this.readAutomation(id),
            () => this.details.get(id)?.failure
        );
    }

    followRun(id: string): () => void {
        return this.#follow(
            `run:${id}`,
            'runs',
            () => this.readRun(id),
            () => this.runDetails.get(id)?.failure
        );
    }

    async readList(): Promise<void> {
        try {
            await this.#listAnswers.read(this.api.list, automations =>
                runInAction(() => {
                    this.automations = automations;
                    this.listState = 'ready';
                    this.listFailure = undefined;
                })
            );
        } catch (error) {
            runInAction(() => {
                this.listFailure = failureOf(error);
                if (this.listState === 'loading') this.listState = 'failed';
            });
        }
    }

    async readAutomation(id: string): Promise<void> {
        try {
            await this.#answersOf(id).read(
                () => this.api.read(id),
                detail => runInAction(() => this.#showAutomation(detail))
            );
        } catch (error) {
            runInAction(() => this.details.set(id, { value: this.details.get(id)?.value, failure: failureOf(error) }));
        }
    }

    async readRun(id: string): Promise<void> {
        try {
            const run = await this.api.readRun(id);
            runInAction(() => {
                const known = this.runDetails.get(id)?.value;
                this.runDetails.set(id, { value: known && known.revision > run.revision ? known : run });
            });
        } catch (error) {
            runInAction(() =>
                this.runDetails.set(id, { value: this.runDetails.get(id)?.value, failure: failureOf(error) })
            );
        }
    }

    #answersOf(id: string): AnswersInOrder {
        const known = this.#answers.get(id) ?? new AnswersInOrder();
        this.#answers.set(id, known);
        return known;
    }

    /** What an action answered with. Everything asked for before it is older. */
    putAutomation(detail: AutomationDetail): void {
        const known = this.details.get(detail.id)?.value;
        // Somebody saved again while the answer was on its way.
        if (known && known.version > detail.version) return;
        this.#answersOf(detail.id).act();
        this.#listAnswers.act();
        this.#showAutomation(detail);
    }

    #showAutomation(detail: AutomationDetail): void {
        const known = this.details.get(detail.id)?.value;
        if (known && known.version > detail.version) return;
        this.details.set(detail.id, { value: detail });
        const { document: _d, versions: _v, changes: _c, problems: _p, warnings: _w, ...item } = detail;
        this.automations = this.automations.some(({ id }) => id === item.id)
            ? this.automations.map(old => (old.id === item.id ? item : old))
            : [...this.automations, item].sort((a, b) => a.name.localeCompare(b.name));
    }

    /** A deleted automation leaves the list at once. Its runs stay. */
    forget(id: string): void {
        this.#listAnswers.act();
        this.automations = this.automations.filter(item => item.id !== id);
        this.details.delete(id);
        const draft = this.drafts.get(id);
        if (draft) this.dropDraft(draft);
        this.refreshRuns();
    }

    /** A run an action answered with. Its page takes the part a list has at once, and the rest with the next read. */
    putRun(run: AutomationRunListItem): void {
        for (const list of this.#runLists.values()) list.put(run);
        const known = this.runDetails.get(run.id)?.value;
        if (known && known.revision <= run.revision) this.runDetails.set(run.id, { value: { ...known, ...run } });
        this.refreshRuns();
    }

    refreshRuns(): void {
        for (const { of, read } of this.#open.values()) if (of === 'runs') void read();
    }

    /** Asks Cloud for the numbers now, and for whatever they say has changed. */
    async ask(): Promise<void> {
        if (this.#isAsking) return;
        this.#isAsking = true;
        try {
            const next = await this.api.revision();
            const last = this.revision;
            runInAction(() => {
                this.revision = next;
                this.#clockAhead = next.now - Date.now();
                this.isAway = false;
            });
            if (!last) return;
            const now = Date.now();
            // The chats and logs of a run that is over open again when its device is back.
            const needsOnline =
                [...this.#open.keys()].some(key => key.startsWith('run:')) ||
                [...this.#runLists.values()].some(list =>
                    list.runs.some(run => !isTerminalAutomationRunState(run.state))
                );
            const readsRuns = next.runs !== last.runs || (needsOnline && now - this.#onlineAt >= ONLINE_POLL_MS);
            if (readsRuns) this.#onlineAt = now;
            const isSection = [...this.#interests].some(({ level }) => level === 'section');
            const isListOld = next.automations !== last.automations || next.runs !== last.runs;
            if (isSection && (isListOld || this.listFailure?.kind === 'away')) void this.readList();
            // The numbers have moved on already when a read fails, so it is tried until it works.
            for (const { of, read, hasFailed } of this.#open.values())
                if ((of === 'runs' ? readsRuns : next.automations !== last.automations) || hasFailed()) void read();
        } catch (error) {
            runInAction(() => (this.isAway = failureOf(error).kind === 'away'));
        } finally {
            this.#isAsking = false;
        }
    }

    #schedule(delay: number): void {
        clearTimeout(this.#timer);
        this.#timer = setTimeout(async () => {
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') await this.ask();
            if (this.#interests.size > 0) this.#schedule(AUTOMATIONS_POLL_MS);
        }, delay);
    }

    #stop(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;
    }

    /* --------------------------------- Drafts -------------------------------- */

    /** The open edit of an automation: the one a person left, or a new one over what Cloud has. */
    draftOf(detail: AutomationDetail): AutomationDraft {
        let draft = this.drafts.get(detail.id);
        if (!draft) {
            draft = new AutomationDraft(this, detail.document, detail);
            this.drafts.set(detail.id, draft);
        }
        return draft;
    }

    /** The edit on the screen that would be lost by leaving it. */
    get unsaved(): AutomationDraft | undefined {
        return [...this.drafts.values()].find(draft => draft.isOnScreen && draft.isTouched);
    }

    holds(draft: AutomationDraft): boolean {
        return [...this.drafts.values()].includes(draft);
    }

    dropDraft(draft: AutomationDraft): void {
        for (const [key, value] of this.drafts) if (value === draft) this.drafts.delete(key);
        draft.dispose();
    }
}

const stores = new WeakMap<Backends, Map<string, AutomationsStore>>();

/** The automations of the Space a project shows. Nothing for a Space that is not in Cloud, or whose account is not signed in. */
export function automationsOf(root: RootStore, projectId: string | null | undefined): AutomationsStore | undefined {
    const space = projectId ? root.spaceForUiProject(projectId) : undefined;
    const connection = space && root.backends?.connectionOfBackend(space.backendId);
    if (!space || !root.backends || !connection?.user) return undefined;

    const key = JSON.stringify([connection.id, connection.user.id, space.spaceId]);
    let known = stores.get(root.backends);
    if (!known) {
        known = new Map();
        stores.set(root.backends, known);
    }
    let store = known.get(key);
    if (!store) {
        store = new AutomationsStore(root.backends, connection.id, space.spaceId, () =>
            root.organizationIdOfSpace(space)
        );
        known.set(key, store);
    }
    return store;
}
