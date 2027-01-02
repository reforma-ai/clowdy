import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observable, runInAction } from 'mobx';

import { isTransientFailure } from '../../backends/backendOutbox';
import { accountOf, isAway } from '../../backends/backendsStore';
import { connectionName, isConnected } from '../../backends/backendsView';
import { isConflict, isMissing, listNotes, type MemoryPlace, memoryPath } from '../../memory/memoryApi';
import { reasonOf } from '../../remote/remoteActions';
import { formatAgo } from '../../tasks/taskView';

import type {
    BackendActor,
    MemoryNote,
    MemoryNoteInput,
    MemoryNoteSummary,
    MemoryNoteType,
    Project,
} from '@clowdy/protocol';
import type { BackendConnection } from '../../../bridge/backends';
import type { RootStore } from '../../../stores';
import type { Backends } from '../../backends/backendsStore';

/** One entry of the Memory page: the user's personal notes, or one Space's. */
export interface MemoryScope {
    /** `personal`, or `<backendId>:<spaceId>`: the id of its sub-page on the settings stack. */
    key: string;
    label: string;
    connection: BackendConnection;
    spaceId?: string;
    /** The Space as a project, for its icon. */
    project?: Project;
}

export const PERSONAL_SCOPE = 'personal';

export const placeOf = (scope: MemoryScope): MemoryPlace => ({
    connectionId: scope.connection.id,
    ...(scope.spaceId !== undefined && { spaceId: scope.spaceId }),
});

/** "About you" on the personal home, then every Space this window knows that lives on a backend: its own linked ones, then the shared ones. */
export function memoryScopes(root: RootStore): MemoryScope[] {
    const backends = root.backends;

    if (!backends) return [];

    const scopes: MemoryScope[] = [];
    const remote = backends.activeRemote;
    const home = remote && (isAway(remote) || (isConnected(remote) && remote.user)) ? remote : undefined;

    if (home) scopes.push({ key: PERSONAL_SCOPE, label: m.desktop_memory_about_you(), connection: home });

    const seen = new Set<string>();

    for (const project of root.projects) {
        const link = backends.linkOf(project.id);
        const connection = link && backends.connectionOfBackend(link.backendId);

        if (!link || !connection) continue;

        const key = `${link.backendId}:${link.spaceId}`;

        if (seen.has(key)) continue;

        seen.add(key);
        scopes.push({ key, label: project.name, connection, spaceId: link.spaceId, project });
    }

    for (const choice of root.sharedSpaces) {
        const backendId = choice.connection.backendId;
        const key = `${backendId}:${choice.space.id}`;

        if (!backendId || seen.has(key)) continue;

        seen.add(key);
        scopes.push({
            key,
            label: choice.space.name,
            connection: choice.connection,
            spaceId: choice.space.id,
            project: root.sharedProject(choice),
        });
    }

    return scopes;
}

/** Reads from the backend and keeps the answer; while the backend is away the answer kept last stands in. */
async function readKept<T>(
    backends: Backends,
    connection: BackendConnection,
    part: string,
    read: () => Promise<T>
): Promise<T> {
    const account = accountOf(connection);

    try {
        const value = await read();

        if (account && value !== undefined) backends.cache.save(account, part, value);

        return value;
    } catch (error) {
        const kept = account && isTransientFailure(error) ? await backends.cache.read<T>(account, part) : undefined;

        if (kept === undefined) throw error;

        return kept;
    }
}

interface MemorySummary {
    personal: number;
    spaces: Array<{ spaceId: string; count: number }>;
}

/** The note counts of each backend the page lists (`GET /v1/memory/summary`); a backend without memory, or one that failed, has none. */
export class MemoryCounts {
    readonly #summaries = observable.map<string, MemorySummary | null>({}, { deep: false });
    readonly #backends: Backends;

    constructor(backends: Backends) {
        this.#backends = backends;
        makeAutoObservable(this);
    }

    /** Reads the counts of the connections the scopes are on. */
    async refresh(scopes: readonly MemoryScope[]): Promise<void> {
        const connections = new Map(scopes.map(scope => [scope.connection.id, scope.connection]));

        await Promise.all(
            [...connections.values()].map(async connection => {
                const summary = await readKept(this.#backends, connection, 'memory:summary', () =>
                    this.#backends.request<MemorySummary>(connection.id, 'GET', '/v1/memory/summary')
                ).catch(() => null);

                runInAction(() => this.#summaries.set(connection.id, summary));
            })
        );
    }

    countOf(scope: MemoryScope): number | undefined {
        const summary = this.#summaries.get(scope.connection.id);

        if (!summary) return undefined;

        if (scope.spaceId === undefined) return summary.personal;

        return summary.spaces.find(space => space.spaceId === scope.spaceId)?.count ?? 0;
    }
}

export type NotesStatus = 'loading' | 'ready' | 'missing' | 'failed';

/** What a write answered: kept, refused because the note changed or the name is taken, or failed for another reason. */
export type WriteResult =
    | { ok: true; note: MemoryNote }
    | { ok: false; conflict: true; message: string }
    | { ok: false; conflict: false; message: string };

/** The notes of one scope as its sub-page shows them, with the writes it makes. */
export class MemoryNotes {
    status: NotesStatus = 'loading';
    notes: MemoryNoteSummary[] = [];
    error = '';
    /** Member names of the Space, for the author line; read once and best effort. */
    names = new Map<string, string>();
    readonly scope: MemoryScope;
    readonly #backends: Backends;
    #reads = 0;

    constructor(backends: Backends, scope: MemoryScope) {
        this.#backends = backends;
        this.scope = scope;
        makeAutoObservable(this, { scope: false });
    }

    get place(): MemoryPlace {
        return placeOf(this.scope);
    }

    async load(): Promise<void> {
        const read = ++this.#reads;

        try {
            const notes = await readKept(
                this.#backends,
                this.scope.connection,
                `memory:${this.scope.spaceId ?? PERSONAL_SCOPE}`,
                () => listNotes(this.#backends, this.place)
            );

            runInAction(() => {
                if (read !== this.#reads) return;
                this.notes = notes ?? [];
                this.status = notes ? 'ready' : 'missing';
                this.error = '';
            });
        } catch (error) {
            runInAction(() => {
                if (read !== this.#reads) return;
                this.status = 'failed';
                this.error = reasonOf(error);
            });
        }

        if (this.scope.spaceId !== undefined && this.names.size === 0) void this.#loadNames();
    }

    read(id: string): Promise<MemoryNote> {
        return this.#backends.request<MemoryNote>(this.scope.connection.id, 'GET', memoryPath(this.place, id));
    }

    create(input: MemoryNoteInput): Promise<WriteResult> {
        return this.#write(() =>
            this.#backends.request<MemoryNote>(this.scope.connection.id, 'POST', memoryPath(this.place), input)
        );
    }

    /** Sends the change with the revision it was made on: a note an agent changed meanwhile is refused, not overwritten. */
    update(note: MemoryNote, input: Partial<MemoryNoteInput>): Promise<WriteResult> {
        return this.#write(() =>
            this.#backends.request<MemoryNote>(this.scope.connection.id, 'PATCH', memoryPath(this.place, note.id), {
                ...input,
                expectedRevision: note.revision,
            })
        );
    }

    async remove(id: string): Promise<string | undefined> {
        try {
            await this.#backends.request(this.scope.connection.id, 'DELETE', memoryPath(this.place, id));
            await this.load();
            return undefined;
        } catch (error) {
            // Already gone is what was asked for.
            if (isMissing(error)) {
                await this.load();
                return undefined;
            }
            return reasonOf(error);
        }
    }

    /** Who last wrote a note, in words. */
    authorOf(author: BackendActor): string {
        if (author.kind === 'agent') {
            const machine = this.#backends.directories
                .get(this.scope.connection.id)
                ?.machines.find(candidate => candidate.id === author.machineId);

            return machine ? m.desktop_connections_agent_on_v0({ v0: machine.name }) : m.desktop_memory_agent();
        }

        if (author.userId === this.scope.connection.user?.id) return m.desktop_memory_you();

        return this.names.get(author.userId) ?? m.desktop_memory_member();
    }

    /** "Last written by You 2 hours ago". */
    writtenLine(note: MemoryNoteSummary, now = Date.now()): string {
        return m.desktop_memory_written_by({ who: this.authorOf(note.author), when: formatAgo(note.updatedAt, now) });
    }

    /** Where the notes are kept, for the line under the sub-page's title. */
    get whereLine(): string {
        return m.desktop_memory_kept_on({ backend: connectionName(this.scope.connection) });
    }

    async #write(send: () => Promise<MemoryNote>): Promise<WriteResult> {
        try {
            const note = await send();
            await this.load();
            return { ok: true, note };
        } catch (error) {
            if (isConflict(error)) return { ok: false, conflict: true, message: reasonOf(error) };
            return { ok: false, conflict: false, message: reasonOf(error) };
        }
    }

    async #loadNames(): Promise<void> {
        const users = await this.#backends
            .request<Array<{ id: string; name: string; kind?: string }>>(
                this.scope.connection.id,
                'GET',
                `/v1/spaces/${encodeURIComponent(this.scope.spaceId!)}/assignees`
            )
            .catch(() => []);

        runInAction(() => {
            this.names = new Map(
                (Array.isArray(users) ? users : [])
                    .filter(({ kind }) => kind !== 'role')
                    .map(user => [user.id, user.name])
            );
        });
    }
}

/** The type of a note in words. */
export function typeLabel(type: MemoryNoteType): string {
    switch (type) {
        case 'user':
            return m.desktop_memory_type_user();
        case 'feedback':
            return m.desktop_memory_type_feedback();
        case 'project':
            return m.desktop_memory_type_project();
        case 'reference':
            return m.desktop_memory_type_reference();
    }
}
