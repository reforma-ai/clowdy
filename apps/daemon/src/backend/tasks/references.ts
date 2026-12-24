import { isSafeTaskOutputUrl, MAX_TASK_OUTPUT_TITLE, MAX_TASK_OUTPUT_URL, MAX_TASK_REFERENCES } from '@clowdy/protocol';

import { queryOne } from '../database';
import { invalid, list, text } from './context';
import { recordTaskEvents } from './events';

import type { BackendActor, BackendTaskReference } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';

export type ReferenceRow = { taskId: string } & (
    | { kind: 'file'; folderId: string; path: string; url: null; title: null }
    | { kind: 'url'; folderId: null; path: null; url: string; title: string | null }
);

export function referenceFromRow(row: ReferenceRow): BackendTaskReference {
    return row.kind === 'url'
        ? { kind: 'url', url: row.url, ...(row.title && { title: row.title }) }
        : { folderId: row.folderId, path: row.path };
}

export function outputUrl(value: unknown): string {
    const url = text(value, 'The output URL', MAX_TASK_OUTPUT_URL).trim();
    if (!isSafeTaskOutputUrl(url)) throw invalid('The output URL must use HTTP or HTTPS without credentials');
    const normalized = new URL(url).href;
    if (normalized.length > MAX_TASK_OUTPUT_URL)
        throw invalid(`The output URL must be up to ${MAX_TASK_OUTPUT_URL} characters`);
    return normalized;
}

function relativePath(value: unknown): string {
    const path = text(value, 'A reference path', 4096).replaceAll('\\', '/');
    if (path.startsWith('/') || /^[a-z]:/i.test(path) || path.split('/').includes('..'))
        throw invalid('A reference path is relative to its folder and stays inside it');
    return path.replace(/^\.\/+/, '') || '.';
}

export function parseReferences(value: unknown): BackendTaskReference[] {
    const references = list(value, 'references');
    if (references.length > MAX_TASK_REFERENCES) throw invalid(`At most ${MAX_TASK_REFERENCES} outputs are allowed`);
    const seen = new Set<string>();
    return references.flatMap(reference => {
        if (!reference || typeof reference !== 'object') throw invalid('An output is a file/folder or an HTTP(S) URL');
        const item = reference as Record<string, unknown>;
        let parsed: BackendTaskReference;
        if (item.kind === 'url') {
            const url = outputUrl(item.url);
            const title =
                item.title === undefined
                    ? undefined
                    : text(item.title, 'The output title', MAX_TASK_OUTPUT_TITLE).trim();
            if (title === '') throw invalid('The output title cannot be empty');
            parsed = { kind: 'url', url, ...(title && { title }) };
        } else {
            if (item.kind !== undefined && item.kind !== 'file') throw invalid('An output kind is file or url');
            const folderId = text(item.folderId, 'A reference folder', 200).trim();
            if (!folderId) throw invalid('A reference needs its folder');
            parsed = { folderId, path: relativePath(item.path) };
        }
        const key =
            parsed.kind === 'url'
                ? JSON.stringify(['url', parsed.url])
                : JSON.stringify(['file', parsed.folderId, parsed.path]);
        if (seen.has(key)) return [];
        seen.add(key);
        return [parsed];
    });
}

export async function insertReference(
    tx: BackendTransaction,
    taskId: string,
    position: number,
    reference: BackendTaskReference
): Promise<void> {
    await tx.execute(
        'INSERT INTO task_references ("taskId",position,"folderId",path,kind,url,title) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
        reference.kind === 'url'
            ? [taskId, position, null, null, 'url', reference.url, reference.title ?? null]
            : [taskId, position, reference.folderId, reference.path, 'file', null, null]
    );
}

/** Called on the Space write line, so a repeated PR update cannot append the same URL twice. */
export async function recordPullRequestOutput(
    tx: BackendTransaction,
    taskId: string,
    prUrl: string,
    actor: BackendActor
): Promise<void> {
    const url = outputUrl(prUrl);
    if (
        await queryOne(tx, 'SELECT 1 FROM task_references WHERE "taskId"=$1 AND kind=$2 AND url=$3', [
            taskId,
            'url',
            url,
        ])
    )
        return;
    const row = (await queryOne<{ position: number; count: number }>(
        tx,
        'SELECT COALESCE(MAX(position),-1)+1 AS position, COUNT(*) AS count FROM task_references WHERE "taskId"=$1',
        [taskId]
    ))!;
    if (Number(row.count) >= MAX_TASK_REFERENCES) return;
    await insertReference(tx, taskId, Number(row.position), { kind: 'url', url });
    const now = Date.now();
    await recordTaskEvents(tx, [{ taskId, actor, kind: 'edited', field: 'references', createdAt: now }]);
    await tx.execute('UPDATE tasks SET revision=revision+1, "updatedAt"=$1 WHERE id=$2', [now, taskId]);
}
