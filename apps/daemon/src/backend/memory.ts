import { MEMORY_LIMITS, MEMORY_NAME_PATTERN, MEMORY_NOTE_TYPES, MEMORY_RESERVED_NAMES } from '@clowdy/protocol';

import { databaseNumber } from './database';
import { BackendError } from './errors';
import { assertChatOwner } from './tasks';

import type {
    BackendActor,
    BackendPrincipal,
    BackendSpaceId,
    MemoryNote,
    MemoryNoteInput,
    MemoryNoteSummary,
    MemoryNoteType,
    MemoryScope,
} from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { BackendMachines } from './machines';
import type { BackendStore } from './store';
import type { BackendExecution } from './tasks';

interface NoteRow {
    id: string;
    name: string;
    description: string;
    type: MemoryNoteType;
    body: string;
    revision: number | bigint;
    author: string;
    createdAt: number | bigint;
    updatedAt: number | bigint;
}
/** Whose notes a call reaches and who writes them. */
interface MemorySubject {
    scope: MemoryScope;
    subjectId: string;
    actor: BackendActor;
}
type NoteChanges = Partial<MemoryNoteInput> & { expectedRevision?: number };

const COLUMNS = 'id, name, description, type, body, revision, author, "createdAt", "updatedAt"';
const INPUT_KEYS = ['name', 'description', 'type', 'body'] as const;
const invalid = (detail: string) => new BackendError('invalid', detail);

function name(value: unknown): string {
    if (typeof value !== 'string' || value.length > MEMORY_LIMITS.name || !MEMORY_NAME_PATTERN.test(value))
        throw invalid(
            `A note name is kebab-case: lowercase letters, digits and single hyphens, up to ${MEMORY_LIMITS.name} characters`
        );
    if (MEMORY_RESERVED_NAMES.includes(value)) throw invalid(`A note cannot be named ${value}`);
    return value;
}
/** A unique constraint refused the write: SQLite's `SQLITE_CONSTRAINT_UNIQUE` or PostgreSQL's `23505`. */
export function isUniqueViolation(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const { code, errno } = error as { code?: unknown; errno?: unknown };
    return code === 'SQLITE_CONSTRAINT_UNIQUE' || errno === '23505' || code === '23505';
}
function description(value: unknown): string {
    if (
        typeof value !== 'string' ||
        !value.trim() ||
        value.length > MEMORY_LIMITS.description ||
        /[\0\r\n]/.test(value)
    )
        throw invalid(`A note description is one line of up to ${MEMORY_LIMITS.description} characters`);
    return value;
}
function type(value: unknown): MemoryNoteType {
    if (!MEMORY_NOTE_TYPES.includes(value as MemoryNoteType))
        throw invalid(`A note type is one of ${MEMORY_NOTE_TYPES.join(', ')}`);
    return value as MemoryNoteType;
}
function body(value: unknown): string {
    if (typeof value !== 'string' || value.length > MEMORY_LIMITS.body || value.includes('\0'))
        throw invalid(`A note body is text up to ${MEMORY_LIMITS.body} characters`);
    return value;
}
function noteInput(value: unknown): MemoryNoteInput {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('A note is an object');
    const record = value as Record<string, unknown>;
    if (Object.keys(record).some(key => !(INPUT_KEYS as readonly string[]).includes(key)))
        throw invalid(`A note has only ${INPUT_KEYS.join(', ')}`);
    return {
        name: name(record.name),
        description: description(record.description),
        type: type(record.type),
        body: body(record.body),
    };
}
function noteChanges(value: Record<string, unknown>): NoteChanges {
    const keys = Object.keys(value);
    if (
        !keys.length ||
        keys.some(key => key !== 'expectedRevision' && !(INPUT_KEYS as readonly string[]).includes(key))
    )
        throw invalid(`A note change sets some of ${INPUT_KEYS.join(', ')} and may name expectedRevision`);
    const changes: NoteChanges = {};
    if (value.name !== undefined) changes.name = name(value.name);
    if (value.description !== undefined) changes.description = description(value.description);
    if (value.type !== undefined) changes.type = type(value.type);
    if (value.body !== undefined) changes.body = body(value.body);
    if (value.expectedRevision !== undefined) {
        if (!Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0)
            throw invalid('expectedRevision is a revision number');
        changes.expectedRevision = value.expectedRevision as number;
    }
    if (!INPUT_KEYS.some(key => changes[key] !== undefined)) throw invalid('A note change sets at least one field');
    return changes;
}
function summary(row: NoteRow): MemoryNoteSummary {
    return {
        id: row.id,
        name: row.name,
        description: row.description,
        type: row.type,
        revision: databaseNumber(row.revision),
        author: JSON.parse(row.author) as BackendActor,
        createdAt: databaseNumber(row.createdAt),
        updatedAt: databaseNumber(row.updatedAt),
    };
}
const note = (row: NoteRow): MemoryNote => ({ ...summary(row), body: row.body });
/** Type in the order of `MEMORY_NOTE_TYPES`, then name. */
const byTypeAndName = (a: MemoryNoteSummary, b: MemoryNoteSummary) =>
    MEMORY_NOTE_TYPES.indexOf(a.type) - MEMORY_NOTE_TYPES.indexOf(b.type) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Agent memory notes of one backend. A Space's notes belong to the Space: anyone who reaches it reads them, and writes follow task
 * writes (refused in an archived Space). Personal notes belong to one user: a client is its own user; a worker acts for the chat
 * owner it names when the backend accepts that owner on the machine, else for the machine's owner. `spaceId` null means personal.
 */
export class BackendMemory {
    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines
    ) {}
    private async subject(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        execution: BackendExecution,
        write: boolean
    ): Promise<MemorySubject> {
        if (principal.backendId !== this.store.backendId) throw new BackendError('forbidden');
        let machine: { id: string; ownerUserId: string } | undefined;
        if (spaceId !== null) {
            machine = (await this.store.spaceFor(tx, principal, spaceId)).machine;
            if (write) await this.store.assertSpaceWritable(tx, spaceId);
        } else if (principal.kind === 'worker') {
            machine =
                (await tx.one<{ id: string; ownerUserId: string }>(
                    'SELECT id, "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
                    [principal.machineId]
                )) ?? undefined;
            if (!machine) throw new BackendError('forbidden');
        } else if (principal.kind !== 'client') throw new BackendError('forbidden');
        if (principal.kind === 'client') {
            const actor: BackendActor = { kind: 'user', userId: principal.userId };
            return { scope: spaceId === null ? 'personal' : 'space', subjectId: spaceId ?? principal.userId, actor };
        }
        let ownerUserId = machine!.ownerUserId;
        if (execution.ownerUserId !== undefined) {
            await assertChatOwner(
                this.store,
                this.machines,
                tx,
                machine!.id,
                execution.ownerUserId,
                spaceId ?? undefined
            );
            ownerUserId = execution.ownerUserId;
        } else if (spaceId === null) {
            // The machine's owner, who may since have been disabled: a worker never reads a disabled account's notes.
            const active = await tx.one('SELECT 1 FROM users WHERE id=$1 AND "disabledAt" IS NULL', [ownerUserId]);
            if (!active) throw new BackendError('forbidden');
        }
        const actor: BackendActor = {
            kind: 'agent',
            machineId: machine!.id,
            ownerUserId,
            ...(execution.chatId && { chatId: execution.chatId }),
            ...(execution.runId && { runId: execution.runId }),
        };
        return { scope: spaceId === null ? 'personal' : 'space', subjectId: spaceId ?? ownerUserId, actor };
    }
    private async rows(tx: BackendTransaction, subject: MemorySubject): Promise<NoteRow[]> {
        return await tx.all<NoteRow>(`SELECT ${COLUMNS} FROM memory_notes WHERE scope=$1 AND "subjectId"=$2`, [
            subject.scope,
            subject.subjectId,
        ]);
    }
    /** A note by its ID or its name. */
    private async row(tx: BackendTransaction, subject: MemorySubject, reference: string): Promise<NoteRow> {
        const row = await tx.one<NoteRow>(
            `SELECT ${COLUMNS} FROM memory_notes WHERE scope=$1 AND "subjectId"=$2 AND (id=$3 OR name=$4)`,
            [subject.scope, subject.subjectId, reference, reference]
        );
        if (!row) throw new BackendError('not_found', 'Note not found');
        return row;
    }
    private async count(tx: BackendTransaction, subject: MemorySubject): Promise<number> {
        const row = await tx.one<{ count: number | bigint }>(
            'SELECT COUNT(*) AS count FROM memory_notes WHERE scope=$1 AND "subjectId"=$2',
            [subject.scope, subject.subjectId]
        );
        return databaseNumber(row?.count ?? 0);
    }
    /** Null when the name is already used in the scope. */
    private async insert(
        tx: BackendTransaction,
        subject: MemorySubject,
        input: MemoryNoteInput
    ): Promise<NoteRow | null> {
        const now = Date.now();
        const row: NoteRow = {
            id: `mem_${crypto.randomUUID()}`,
            ...input,
            revision: 1,
            author: JSON.stringify(subject.actor),
            createdAt: now,
            updatedAt: now,
        };
        const inserted = await tx.execute(
            `INSERT INTO memory_notes (id,scope,"subjectId",name,description,type,body,revision,author,"createdAt","updatedAt")
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(scope,"subjectId",name) DO NOTHING`,
            [
                row.id,
                subject.scope,
                subject.subjectId,
                row.name,
                row.description,
                row.type,
                row.body,
                1,
                row.author,
                now,
                now,
            ]
        );
        return inserted ? row : null;
    }
    async writeScope(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        execution: BackendExecution = {}
    ): Promise<string> {
        const subject = await this.subject(tx, principal, spaceId, execution, true);
        return `${subject.scope}:${subject.subjectId}`;
    }
    async list(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        execution: BackendExecution = {}
    ): Promise<{ notes: MemoryNoteSummary[] }> {
        const subject = await this.subject(tx, principal, spaceId, execution, false);
        return { notes: (await this.rows(tx, subject)).map(summary).sort(byTypeAndName) };
    }
    async get(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        reference: string,
        execution: BackendExecution = {}
    ): Promise<MemoryNote> {
        const subject = await this.subject(tx, principal, spaceId, execution, false);
        return note(await this.row(tx, subject, reference));
    }
    async create(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        value: unknown,
        execution: BackendExecution = {}
    ): Promise<MemoryNote> {
        const subject = await this.subject(tx, principal, spaceId, execution, true);
        const input = noteInput(value);
        if ((await this.count(tx, subject)) >= MEMORY_LIMITS.notes)
            throw invalid(`This memory holds the most notes it can (${MEMORY_LIMITS.notes}); delete or update one`);
        const row = await this.insert(tx, subject, input);
        if (!row) throw new BackendError('conflict', `A note named ${input.name} already exists`);
        return note(row);
    }
    async update(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        reference: string,
        value: Record<string, unknown>,
        execution: BackendExecution = {}
    ): Promise<MemoryNote> {
        const subject = await this.subject(tx, principal, spaceId, execution, true);
        const changes = noteChanges(value);
        const current = await this.row(tx, subject, reference);
        const revision = databaseNumber(current.revision);
        if (changes.expectedRevision !== undefined && changes.expectedRevision !== revision)
            throw new BackendError('conflict', `The note changed since revision ${changes.expectedRevision}`);
        if (
            changes.name !== undefined &&
            changes.name !== current.name &&
            (await tx.one('SELECT 1 FROM memory_notes WHERE scope=$1 AND "subjectId"=$2 AND name=$3', [
                subject.scope,
                subject.subjectId,
                changes.name,
            ]))
        )
            throw new BackendError('conflict', `A note named ${changes.name} already exists`);
        const next: NoteRow = {
            ...current,
            name: changes.name ?? current.name,
            description: changes.description ?? current.description,
            type: changes.type ?? current.type,
            body: changes.body ?? current.body,
            revision: revision + 1,
            author: JSON.stringify(subject.actor),
            updatedAt: Date.now(),
        };
        // The revision guard also settles two writers racing past the check above.
        const updated = await tx
            .execute(
                'UPDATE memory_notes SET name=$1, description=$2, type=$3, body=$4, revision=$5, author=$6, "updatedAt"=$7 WHERE id=$8 AND revision=$9',
                [
                    next.name,
                    next.description,
                    next.type,
                    next.body,
                    next.revision,
                    next.author,
                    next.updatedAt,
                    current.id,
                    revision,
                ]
            )
            .catch(error => {
                // A rename racing another writer past the name check above.
                if (isUniqueViolation(error))
                    throw new BackendError('conflict', `A note named ${next.name} already exists`);
                throw error;
            });
        if (!updated) throw new BackendError('conflict', `The note changed since revision ${revision}`);
        return note(next);
    }
    async remove(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        reference: string,
        execution: BackendExecution = {}
    ): Promise<{ noteId: string }> {
        const subject = await this.subject(tx, principal, spaceId, execution, true);
        const row = await this.row(tx, subject, reference);
        await tx.execute('DELETE FROM memory_notes WHERE id=$1', [row.id]);
        return { noteId: row.id };
    }
    /** Copies notes in. A name already present, a repeated name and a note past the limit are skipped, never overwritten. */
    async import(
        tx: BackendTransaction,
        principal: BackendPrincipal,
        spaceId: BackendSpaceId | null,
        value: Record<string, unknown>,
        execution: BackendExecution = {}
    ): Promise<{ imported: number; skipped: string[] }> {
        const subject = await this.subject(tx, principal, spaceId, execution, true);
        if (
            Object.keys(value).some(key => key !== 'notes') ||
            !Array.isArray(value.notes) ||
            value.notes.length > MEMORY_LIMITS.notes
        )
            throw invalid(`An import is { notes } with up to ${MEMORY_LIMITS.notes} notes`);
        const inputs = value.notes.map(noteInput);
        let count = await this.count(tx, subject);
        let imported = 0;
        const skipped: string[] = [];
        for (const input of inputs) {
            if (count >= MEMORY_LIMITS.notes || !(await this.insert(tx, subject, input))) {
                skipped.push(input.name);
                continue;
            }
            count++;
            imported++;
        }
        return { imported, skipped };
    }
    /** Client only: the caller's personal note count and the count of every Space they reach, archived ones included. */
    async summary(
        tx: BackendTransaction,
        principal: BackendPrincipal
    ): Promise<{ personal: number; spaces: Array<{ spaceId: BackendSpaceId; count: number }> }> {
        if (principal.backendId !== this.store.backendId || principal.kind !== 'client')
            throw new BackendError('forbidden');
        const actor: BackendActor = { kind: 'user', userId: principal.userId };
        const personal = await this.count(tx, { scope: 'personal', subjectId: principal.userId, actor });
        const spaces = await this.store.spaces(tx, principal, true);
        const counts = new Map<string, number>();
        if (spaces.length) {
            const rows = await tx.all<{ subjectId: string; count: number | bigint }>(
                `SELECT "subjectId", COUNT(*) AS count FROM memory_notes WHERE scope='space' AND "subjectId" IN (${spaces
                    .map((_, index) => `$${index + 1}`)
                    .join(',')}) GROUP BY "subjectId"`,
                spaces.map(space => space.id)
            );
            for (const row of rows) counts.set(row.subjectId, databaseNumber(row.count));
        }
        return { personal, spaces: spaces.map(space => ({ spaceId: space.id, count: counts.get(space.id) ?? 0 })) };
    }
}
