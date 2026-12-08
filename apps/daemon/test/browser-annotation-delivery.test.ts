import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { promptImages } from '../src/engine/acp/prompt-images';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { Attachment, BrowserAnnotation, Chat } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV8AAAAASUVORK5CYII=',
    'base64'
);
const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };

async function uploadAnnotation(
    h: Harness,
    projectId: string,
    draftId: string,
    name: string,
    bytes = png
): Promise<Attachment> {
    const pinId = crypto.randomUUID();
    const pin = await h.fetch(
        `/v1/projects/${projectId}/annotation-capture-pins/${pinId}?draftId=${encodeURIComponent(draftId)}`,
        { method: 'PUT' }
    );
    expect(pin.status).toBe(200);
    const response = await h.fetch(
        `/v1/projects/${projectId}/annotation-images?draftId=${encodeURIComponent(draftId)}&pinId=${pinId}&name=${name}`,
        { method: 'POST', headers: { 'content-type': 'image/png' }, body: bytes }
    );
    expect(response.status).toBe(200);
    return response.json() as Promise<Attachment>;
}

describe('browser comment delivery', () => {
    test('a queued message with optional references and an ordinary attachment preserves each image and reaches the agent', async () => {
        const gate = latch();
        const script: Script = async function* ({ number, signal }) {
            yield { type: 'session', sessionId: 's1' };
            if (number === 1) await gate.wait(signal);
            yield { type: 'done', result: 'done' };
        };
        const engine = new ScriptEngine(script);
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        try {
            const project = h.openRepo();
            const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start' }) as { runId: string };
            await waitFor(() => engine.turns.length === 1 && h.run(runId).status === 'running', 'first turn');
            // The isolated desktop check can supply actual native captures to this same delivery scenario.
            type Capture = Pick<BrowserAnnotation, 'page' | 'viewport' | 'target'> & { image: string };
            const captureFile = process.env.CLOWDY_ANNOTATION_CHECK_CAPTURE_FILE;
            const captures: Capture[] | undefined = captureFile
                ? JSON.parse(readFileSync(captureFile, 'utf8'))
                : undefined;
            const bytes = captures?.map(capture =>
                Buffer.from(capture.image.slice('data:image/png;base64,'.length), 'base64')
            ) ?? [png, png];
            if (captureFile) {
                expect(bytes).toHaveLength(2);
                expect(bytes[0]).not.toEqual(bytes[1]);
            }
            const first = await uploadAnnotation(h, project.id, chat.id, 'first.png', bytes[0]);
            const second = await uploadAnnotation(h, project.id, chat.id, 'second.png', bytes[1]);
            const annotation = (id: string, screenshotId: string): BrowserAnnotation => ({
                version: 1 as const,
                id,
                owner: { projectId: project.id, draftId: chat.id },
                comment: id,
                page: { url: 'https://example.com/', document, frame: document },
                viewport: { width: 800, height: 600 },
                target: { kind: 'regions', rects: [{ x: 0, y: 0, width: 1, height: 1 }] },
                screenshotId,
            });
            const annotations = [annotation('first', first.id), annotation('second', second.id)].map((item, index) => {
                const capture = captures?.[index];
                return capture
                    ? { ...item, page: capture.page, viewport: capture.viewport, target: capture.target }
                    : item;
            });
            const route = `/v1/projects/${project.id}/annotation-draft-state?draftId=${chat.id}`;
            const put = (revision: number, comments: BrowserAnnotation[]) =>
                h.fetch(route, {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ revision, annotations: comments }),
                });
            expect((await put(0, annotations)).status).toBe(200);
            expect((await put(0, [])).status).toBe(409);
            expect(h.send('chat.send', { chatId: chat.id, text: 'stale', annotationRevision: 0 }).ok).toBe(false);
            expect(await (await h.fetch(route)).json()).toEqual({ revision: 1, annotations });
            const upload = await h.fetch(`/v1/projects/${project.id}/attachments?name=notes.txt`, {
                method: 'POST',
                body: 'ordinary notes',
            });
            expect(upload.status).toBe(200);
            const ordinary = (await upload.json()) as Attachment;
            const request = {
                requestId: 'annotation-repeat-1',
                chatId: chat.id,
                text: '`browser-comment:second`',
                attachmentIds: [ordinary.id],
                annotations,
                annotationRevision: 1,
            };
            h.ok('chat.send', request);
            // A lost response retried with the same request ID returns the first acceptance.
            const third = await uploadAnnotation(h, project.id, chat.id, 'third.png');
            const newer = [annotation('third', third.id)];
            expect((await put(2, newer)).status).toBe(200);
            h.ok('chat.send', request);
            expect(await (await h.fetch(route)).json()).toEqual({ revision: 3, annotations: newer });
            const queue = getChat(h.store.db, chat.id)?.queue ?? [];
            expect(queue).toHaveLength(1);
            const stored = queue[0]!.annotations!;
            expect(stored.map(item => item.comment)).toEqual(['first', 'second']);
            expect(stored.map(item => item.screenshotId)).not.toEqual([first.id, second.id]);
            expect(
                (await h.fetch(`/v1/projects/${project.id}/annotation-images/${first.id}?draftId=${chat.id}`)).status
            ).toBe(404);
            gate.release();
            await waitFor(() => engine.turns.length === 2, 'queued turn');
            expect(listItems(h.store.db, runId, 0).map(item => item.body)).toContainEqual({
                kind: 'user',
                text: '`browser-comment:second`',
                annotations: stored,
                attachments: [ordinary],
            });
            expect(engine.turns[1]?.prompt).toContain('Comment 1: "first"');
            expect(engine.turns[1]?.prompt).toContain('Comment 2: "second"');
            expect(engine.turns[1]?.files?.map(file => file.id).sort()).toEqual(
                [ordinary.id, ...stored.map(item => item.screenshotId)].sort()
            );
            const turn = engine.turns[1]!;
            const blocks = await promptImages(turn.prompt, turn.files ?? [], true);
            if (captures) {
                expect(blocks.filter(block => block.type === 'image')).toHaveLength(1);
                const mapping = blocks
                    .filter(block => block.type === 'text')
                    .map(block => block.text)
                    .join('\n');
                for (const file of turn.files!.filter(file => file.annotation)) expect(mapping).toContain(file.path);
                expect(mapping).toContain('Mark 1:');
                expect(mapping).toContain('Mark 2:');
            } else {
                expect(blocks.filter(block => block.type === 'image').map(block => block.data)).toEqual([
                    bytes[0]!.toString('base64'),
                    bytes[1]!.toString('base64'),
                ]);
            }
            await expect(promptImages(turn.prompt, turn.files ?? [], false)).rejects.toThrow(
                'cannot receive browser comment images'
            );
            const imageUrl = `/v1/projects/${project.id}/annotation-images/${stored[1]!.screenshotId}`;
            const screenshot = await h.fetch(`${imageUrl}?draftId=${chat.id}`);
            expect(screenshot.status).toBe(200);
            expect(Buffer.from(await screenshot.arrayBuffer())).toEqual(bytes[1]!);
            const firstShot = await h.fetch(
                `/v1/projects/${project.id}/annotation-images/${stored[0]!.screenshotId}?draftId=${chat.id}`
            );
            expect(firstShot.status).toBe(200);
            expect(Buffer.from(await firstShot.arrayBuffer())).toEqual(bytes[0]!);
            const { chat: other } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
            expect((await h.fetch(`${imageUrl}?draftId=${other.id}`)).status).toBe(404);
        } finally {
            await h.stop();
        }
    });
});

test('a taken-back queued comment can be sent again with its image', async () => {
    const gate = latch();
    const script: Script = async function* ({ signal }) {
        yield { type: 'session', sessionId: 's1' };
        await gate.wait(signal);
        yield { type: 'done', result: 'done' };
    };
    const engine = new ScriptEngine(script);
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start' }) as { runId: string };
        await waitFor(() => engine.turns.length === 1 && h.run(runId).status === 'running', 'first turn');
        const file = await uploadAnnotation(h, project.id, chat.id, 'page.png');
        const annotation: BrowserAnnotation = {
            version: 1,
            id: 'first',
            owner: { projectId: project.id, draftId: chat.id },
            comment: 'Change this',
            page: { url: 'https://example.com/', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions', rects: [{ x: 0, y: 0, width: 1, height: 1 }] },
            screenshotId: file.id,
        };
        h.daemon.services.attachments.replaceAnnotationDraft(project.id, chat.id, 0, [annotation]);
        h.ok('chat.send', { chatId: chat.id, text: '', annotations: [annotation], annotationRevision: 1 });
        const queued = getChat(h.store.db, chat.id)!.queue![0]!;
        h.ok('chat.removeQueued', { chatId: chat.id, itemId: queued.id, keepFiles: true });
        h.ok('chat.send', { chatId: chat.id, text: '', annotations: queued.annotations, annotationRevision: 3 });
        expect(getChat(h.store.db, chat.id)!.queue![0]!.annotations![0]).toMatchObject({
            id: 'first',
            comment: 'Change this',
        });
    } finally {
        gate.release();
        await h.stop();
    }
});

test('a missing queued screenshot fails the turn without sending incomplete evidence', async () => {
    const gate = latch();
    const script: Script = async function* ({ signal }) {
        yield { type: 'session', sessionId: 's1' };
        await gate.wait(signal);
        yield { type: 'done', result: 'done' };
    };
    const engine = new ScriptEngine(script);
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    try {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start' }) as { runId: string };
        await waitFor(() => engine.turns.length === 1 && h.run(runId).status === 'running', 'first turn');
        const file = await uploadAnnotation(h, project.id, chat.id, 'page.png');
        const annotation: BrowserAnnotation = {
            version: 1,
            id: 'first',
            owner: { projectId: project.id, draftId: chat.id },
            comment: 'Change this',
            page: { url: 'https://example.com/', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions', rects: [{ x: 0, y: 0, width: 1, height: 1 }] },
            screenshotId: file.id,
        };
        h.daemon.services.attachments.replaceAnnotationDraft(project.id, chat.id, 0, [annotation]);
        h.ok('chat.send', { chatId: chat.id, text: '', annotations: [annotation], annotationRevision: 1 });
        const image = getChat(h.store.db, chat.id)!.queue![0]!.annotations![0]!.screenshotId;
        h.store.db.query('DELETE FROM attachments WHERE id = ?').run(image);
        gate.release();
        await waitFor(() => h.run(runId).status === 'failed', 'missing image failure');
        expect(engine.turns).toHaveLength(1);
        expect(listItems(h.store.db, runId, 0).map(item => item.body)).toContainEqual({
            kind: 'error',
            text: 'A message attachment is unavailable',
        });
    } finally {
        gate.release();
        await h.stop();
    }
});
