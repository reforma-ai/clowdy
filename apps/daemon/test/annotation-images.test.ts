import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';

import { requireProject } from '../src/domain/projects';
import { cleanTempDirs, type Harness, restartHarness, startHarness } from './helpers';

const harnesses: Harness[] = [];
afterAll(cleanTempDirs);
afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop()));
});
const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aN0AAAAASUVORK5CYII=',
    'base64'
);

async function pinnedFetch(h: Harness, url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url, 'http://local');
    const projectId = parsed.pathname.split('/')[3]!;
    const draftId = parsed.searchParams.get('draftId')!;
    const pinId = crypto.randomUUID();
    h.daemon.services.attachments.acquireAnnotationPin(projectId, draftId, pinId);
    parsed.searchParams.set('pinId', pinId);
    try {
        return await h.fetch(`${parsed.pathname}${parsed.search}`, init);
    } finally {
        h.daemon.services.attachments.releaseAnnotationPin(projectId, draftId, pinId);
    }
}

function pinnedUpload(
    h: Harness,
    projectId: string,
    draftId: string,
    upload: Parameters<typeof h.daemon.services.attachments.uploadAnnotation>[2]
) {
    const pinId = crypto.randomUUID();
    const service = h.daemon.services.attachments;
    service.acquireAnnotationPin(projectId, draftId, pinId);
    return service.uploadAnnotation(requireProject(h.store, projectId), draftId, upload, pinId).finally(() => {
        try {
            service.releaseAnnotationPin(projectId, draftId, pinId);
        } catch {}
    });
}

test('annotation images remain with their draft, transfer once, and are isolated from other chats', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const base = `/v1/projects/${project.id}/annotation-images`;
    const suffix = `draftId=${encodeURIComponent(draft)}`;
    const upload = () =>
        pinnedFetch(h, `${base}?${suffix}&name=page.png`, {
            method: 'POST',
            headers: { 'content-type': 'image/png' },
            body: png,
        });
    const first = await upload();
    expect(first.status).toBe(200);
    const image = (await first.json()) as { id: string };
    const other = h.ok('chat.create', { projectId: project.id }).chat;
    expect((await h.fetch(`${base}/${image.id}?draftId=${other.id}`)).status).toBe(404);
    expect((await h.fetch(`/v1/projects/${project.id}/attachments/${image.id}`)).status).toBe(404);
    const store = h.daemon.services.attachments;
    h.store.tx(() => store.bindAnnotationDraft(project.id, other.id, draft, [image.id]));
    expect((await h.fetch(`${base}/${image.id}?draftId=${other.id}`)).status).toBe(200);
    expect((await h.fetch(`${base}/${image.id}?${suffix}`)).status).toBe(200);
    const later = await upload();
    const laterImage = (await later.json()) as { id: string };
    expect(later.status).toBe(200);
    expect(store.claimAnnotations(project.id, other.id, [image.id, laterImage.id]).map(x => x.id)).toEqual([
        image.id,
        laterImage.id,
    ]);
    const another = h.ok('chat.create', { projectId: project.id }).chat;
    expect(() => h.store.tx(() => store.bindAnnotationDraft(project.id, another.id, draft, []))).toThrow();
    store.sweep(Date.now() + 10 * 86400000);
    expect((await h.fetch(`${base}/${image.id}?draftId=${other.id}`)).status).toBe(200);
    const path = store.pathOf(store.claimAnnotations(project.id, other.id, [image.id])[0]!);
    h.ok('chat.delete', { chatId: other.id });
    expect(existsSync(path)).toBe(false);
    expect((await h.fetch(`${base}?${suffix}&name=page.png`, { method: 'POST', body: png })).status).toBe(404);
});

test('invalid image data is refused without leaving an attachment', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const response = await pinnedFetch(
        h,
        `/v1/projects/${project.id}/annotation-images?draftId=${chat.id}&name=x.png`,
        {
            method: 'POST',
            headers: { 'content-type': 'image/png' },
            body: new Uint8Array([1, 2, 3]),
        }
    );
    expect(response.status).toBe(400);
});

test('an upload started before chat creation belongs to the created chat when it finishes', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>(resolve => {
        started = resolve;
    });
    const body = (async function* () {
        started();
        await gate;
        yield png;
    })();
    const pending = pinnedUpload(h, project.id, draft, {
        name: 'page.png',
        contentType: 'image/png',
        body,
        declaredLength: png.length,
    });
    await ready;
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    h.store.tx(() => store.bindAnnotationDraft(project.id, chat.id, draft, []));
    release();
    const image = await pending;
    expect(store.claimAnnotations(project.id, chat.id, [image.id]).map(x => x.id)).toEqual([image.id]);
});

test('an upload finishing after the bound chat is deleted is refused and leaves no image', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>(resolve => {
        started = resolve;
    });
    const body = (async function* () {
        started();
        await gate;
        yield png;
    })();
    const pending = pinnedUpload(h, project.id, draft, {
        name: 'page.png',
        contentType: 'image/png',
        body,
        declaredLength: png.length,
    });
    await ready;
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    h.store.tx(() => store.bindAnnotationDraft(project.id, chat.id, draft, []));
    h.ok('chat.delete', { chatId: chat.id });
    release();
    await expect(pending).rejects.toThrow();
    expect(
        (
            h.store.db.query('SELECT COUNT(*) AS n FROM attachments WHERE project_id = ?').get(project.id) as {
                n: number;
            }
        ).n
    ).toBe(0);
});

test('sending copies screenshot bytes while a failed transaction leaves the draft intact', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const store = h.daemon.services.attachments;
    const upload = await pinnedFetch(
        h,
        `/v1/projects/${project.id}/annotation-images?draftId=${chat.id}&name=page.png`,
        {
            method: 'POST',
            headers: { 'content-type': 'image/png' },
            body: png,
        }
    );
    const image = (await upload.json()) as { id: string };
    let rolledBack = '';
    expect(() =>
        h.store.tx(() => {
            const result = store.copyAnnotationsForSend(project.id, chat.id, [image.id]);
            rolledBack = store.pathOf(result.files[0]!);
            throw new Error('refused');
        })
    ).toThrow();
    expect(existsSync(rolledBack)).toBe(false);
    const result = h.store.tx(() => store.copyAnnotationsForSend(project.id, chat.id, [image.id]));
    expect(result.copies.get(image.id)).not.toBe(image.id);
    expect(store.claimAnnotations(project.id, chat.id, [image.id, result.files[0]!.id]).map(file => file.size)).toEqual(
        [png.length, png.length]
    );
});

test('a draft image quota refuses another upload without discarding existing images', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const base = `/v1/projects/${project.id}/annotation-images?draftId=${chat.id}&name=page.png`;
    const upload = () => pinnedFetch(h, base, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    const images: string[] = [];
    for (let n = 0; n < 8; n++) {
        const response = await upload();
        expect(response.status).toBe(200);
        images.push(((await response.json()) as { id: string }).id);
    }
    expect((await upload()).status).toBe(400);
    expect(h.daemon.services.attachments.claimAnnotations(project.id, chat.id, images).length).toBe(8);
});

test('an original retained for an in-flight edit does not consume active draft quota', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    const base = `/v1/projects/${project.id}/annotation-images?draftId=${chat.id}&name=page.png`;
    const upload = () => pinnedFetch(h, base, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
    const original = (await (await upload()).json()) as { id: string };
    const store = h.daemon.services.attachments;
    h.store.tx(() => {
        const { files } = store.copyAnnotationsForSend(project.id, chat.id, [original.id]);
        store.discard(files.map(file => file.id));
    });
    for (let n = 0; n < 8; n++) expect((await upload()).status).toBe(200);
    expect(store.claimAnnotations(project.id, chat.id, [original.id]).map(file => file.id)).toEqual([original.id]);
});

test('a side-chat draft binds to its actual project and cannot be claimed by another chat', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:ask-${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    const image = await pinnedUpload(h, project.id, draft, {
        name: 'page.png',
        contentType: 'image/png',
        body: (async function* () {
            yield png;
        })(),
        declaredLength: png.length,
    });
    const { chat } = h.ok('chat.create', {
        projectId: project.id,
        sideChat: true,
        annotationDraft: { draftId: draft, screenshotIds: [image.id] },
    });
    const other = h.ok('chat.create', { projectId: project.id }).chat;
    expect(store.claimAnnotations(project.id, chat.id, [image.id]).map(item => item.id)).toEqual([image.id]);
    expect(() => store.claimAnnotations(project.id, other.id, [image.id])).toThrow();
});

test('discarding an unstarted annotation draft deletes its images and prevents later uploads', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const url = `/v1/projects/${project.id}/annotation-drafts?draftId=${encodeURIComponent(draft)}`;
    const upload = () =>
        pinnedFetch(
            h,
            `/v1/projects/${project.id}/annotation-images?draftId=${encodeURIComponent(draft)}&name=page.png`,
            {
                method: 'POST',
                headers: { 'content-type': 'image/png' },
                body: png,
            }
        );
    const image = (await (await upload()).json()) as { id: string };
    const store = h.daemon.services.attachments;
    const path = store.readAnnotation(project.id, draft, image.id).path;
    expect((await h.fetch(url, { method: 'DELETE' })).status).toBe(200);
    expect(existsSync(path)).toBe(false);
    expect((await h.fetch(url, { method: 'DELETE' })).status).toBe(200);
    expect(
        (
            await h.fetch(
                `/v1/projects/${project.id}/annotation-images?draftId=${encodeURIComponent(draft)}&name=page.png`,
                { method: 'POST', body: png }
            )
        ).status
    ).toBe(404);
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    expect(() => h.store.tx(() => store.bindAnnotationDraft(project.id, chat.id, draft, []))).toThrow();
});

test('discarding a side-chat draft waits for a capture already uploading', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:ask-${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>(resolve => {
        started = resolve;
    });
    const body = (async function* () {
        started();
        await gate;
        yield png;
    })();
    const pending = pinnedUpload(h, project.id, draft, {
        name: 'page.png',
        contentType: 'image/png',
        body,
        declaredLength: png.length,
    });
    await ready;
    const result = await h.fetch(`/v1/projects/${project.id}/annotation-drafts?draftId=${encodeURIComponent(draft)}`, {
        method: 'DELETE',
    });
    release();
    expect(result.status).toBe(409);
    await pending;
    expect(
        (
            await h.fetch(`/v1/projects/${project.id}/annotation-drafts?draftId=${encodeURIComponent(draft)}`, {
                method: 'DELETE',
            })
        ).status
    ).toBe(200);
    expect(
        (
            h.store.db.query('SELECT COUNT(*) AS n FROM attachments WHERE project_id = ?').get(project.id) as {
                n: number;
            }
        ).n
    ).toBe(0);
});

test('discard refuses bound and foreign drafts without removing their images', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const other = h.openRepo('another');
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    const response = await pinnedFetch(
        h,
        `/v1/projects/${project.id}/annotation-images?draftId=${encodeURIComponent(draft)}&name=page.png`,
        {
            method: 'POST',
            headers: { 'content-type': 'image/png' },
            body: png,
        }
    );
    const image = (await response.json()) as { id: string };
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    h.store.tx(() => store.bindAnnotationDraft(project.id, chat.id, draft, [image.id]));
    expect(
        (
            await h.fetch(`/v1/projects/${project.id}/annotation-drafts?draftId=${encodeURIComponent(draft)}`, {
                method: 'DELETE',
            })
        ).status
    ).toBe(409);
    expect(
        (
            await h.fetch(`/v1/projects/${other.id}/annotation-drafts?draftId=${encodeURIComponent(draft)}`, {
                method: 'DELETE',
            })
        ).status
    ).toBe(400);
    expect(
        (await h.fetch(`/v1/projects/${project.id}/annotation-drafts?draftId=${chat.id}`, { method: 'DELETE' })).status
    ).toBe(400);
    expect(store.readAnnotation(project.id, chat.id, image.id).record.id).toBe(image.id);
});

test('a failed discard transaction leaves the draft image available', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    const image = await pinnedUpload(h, project.id, draft, {
        name: 'page.png',
        contentType: 'image/png',
        body: (async function* () {
            yield png;
        })(),
        declaredLength: png.length,
    });
    h.store.beforeCommit = () => {
        throw new Error('commit failed');
    };
    expect(() => store.discardAnnotationDraft(project.id, draft)).toThrow('commit failed');
    h.store.beforeCommit = () => undefined;
    expect(store.readAnnotation(project.id, draft, image.id).record.id).toBe(image.id);
    const chat = h.ok('chat.create', {
        projectId: project.id,
        annotationDraft: { draftId: draft, screenshotIds: [image.id] },
    }).chat;
    expect(store.claimAnnotations(project.id, chat.id, [image.id]).map(item => item.id)).toEqual([image.id]);
});

test('draft lookup distinguishes a durable binding, unbound draft and discarded draft within its project', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const other = h.openRepo('another');
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const side = `@new-chat:ask-${project.id}:12345678-1234-4123-8123-123456789abc`;
    const url = (projectId: string, draftId: string) =>
        `/v1/projects/${projectId}/annotation-drafts?draftId=${encodeURIComponent(draftId)}`;
    expect(await (await h.fetch(url(project.id, draft))).json()).toEqual({ state: 'unbound' });
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    h.store.tx(() => h.daemon.services.attachments.bindAnnotationDraft(project.id, chat.id, draft, []));
    expect(await (await h.fetch(url(project.id, draft))).json()).toEqual({ state: 'bound', chatId: chat.id });
    h.ok('chat.delete', { chatId: chat.id });
    expect(await (await h.fetch(url(project.id, draft))).json()).toEqual({ state: 'bound', chatId: chat.id });
    expect((await h.fetch(url(project.id, side), { method: 'DELETE' })).status).toBe(200);
    expect(await (await h.fetch(url(project.id, side))).json()).toEqual({ state: 'discarded' });
    expect((await h.fetch(url(other.id, draft))).status).toBe(400);
    expect((await h.fetch(url(project.id, chat.id))).status).toBe(400);
    expect((await fetch(`${h.url}${url(project.id, draft)}`)).status).toBe(401);
});

test('a capture pin survives binding and prevents a second window discarding its draft', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const pin = crypto.randomUUID();
    const query = `draftId=${encodeURIComponent(draft)}`;
    const pinUrl = `/v1/projects/${project.id}/annotation-capture-pins/${pin}?${query}`;
    const draftUrl = `/v1/projects/${project.id}/annotation-drafts?${query}`;
    const imageUrl = `/v1/projects/${project.id}/annotation-images?${query}&pinId=${pin}&name=page.png`;
    expect((await h.fetch(pinUrl, { method: 'PUT' })).status).toBe(200);
    expect((await h.fetch(pinUrl, { method: 'PUT' })).status).toBe(200);
    expect((await h.fetch(draftUrl, { method: 'DELETE' })).status).toBe(409);
    const image = (await (
        await h.fetch(imageUrl, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png })
    ).json()) as { id: string };
    const again = (await (
        await h.fetch(imageUrl, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png })
    ).json()) as { id: string };
    expect(again.id).toBe(image.id);
    const different = Buffer.from(png);
    different[different.length - 1] ^= 1;
    expect(
        (await h.fetch(imageUrl, { method: 'POST', headers: { 'content-type': 'image/png' }, body: different })).status
    ).toBe(409);
    expect(
        (await h.fetch(imageUrl, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png })).status
    ).toBe(200);
    expect((await h.fetch(`${pinUrl}&onlyEmpty=1`, { method: 'DELETE' })).status).toBe(409);
    expect((await h.fetch(draftUrl, { method: 'DELETE' })).status).toBe(409);
    expect(
        (await h.fetch(`/v1/projects/${project.id}/annotation-images/${image.id}?${query}`, { method: 'DELETE' }))
            .status
    ).toBe(409);
    const chat = h.ok('chat.create', { projectId: project.id }).chat;
    h.store.tx(() => h.daemon.services.attachments.bindAnnotationDraft(project.id, chat.id, draft, [image.id]));
    const boundPinUrl = `/v1/projects/${project.id}/annotation-capture-pins/${pin}?draftId=${chat.id}`;
    expect(await (await h.fetch(boundPinUrl)).json()).toMatchObject({ image: { id: image.id } });
    expect((await h.fetch(boundPinUrl, { method: 'DELETE' })).status).toBe(409);
    expect((await h.fetch(pinUrl, { method: 'DELETE' })).status).toBe(409);
    expect((await h.fetch(draftUrl, { method: 'DELETE' })).status).toBe(409);
    expect(h.daemon.services.attachments.readAnnotation(project.id, chat.id, image.id).record.id).toBe(image.id);
});

test('an upload needs an active pin owned by its own draft', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const first = h.ok('chat.create', { projectId: project.id }).chat;
    const other = h.ok('chat.create', { projectId: project.id }).chat;
    const pin = crypto.randomUUID();
    const pinUrl = `/v1/projects/${project.id}/annotation-capture-pins/${pin}?draftId=${first.id}`;
    const send = (draft: string, pinId?: string) =>
        h.fetch(`/v1/projects/${project.id}/annotation-images?draftId=${draft}&pinId=${pinId ?? ''}&name=x.png`, {
            method: 'POST',
            headers: { 'content-type': 'image/png' },
            body: png,
        });
    expect((await send(first.id)).status).toBe(409);
    expect((await h.fetch(pinUrl, { method: 'PUT' })).status).toBe(200);
    expect((await send(other.id, pin)).status).toBe(404);
    expect(
        (await h.fetch(`/v1/projects/${project.id}/annotation-capture-pins/${pin}?draftId=${other.id}`)).status
    ).toBe(404);
    expect((await h.fetch(pinUrl, { method: 'DELETE' })).status).toBe(200);
    expect((await send(first.id, pin)).status).toBe(409);
});

test('a release received before acquire prevents a delayed acquire reviving the pin', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const pinUrl = `/v1/projects/${project.id}/annotation-capture-pins/${crypto.randomUUID()}?draftId=${encodeURIComponent(draft)}`;
    expect((await h.fetch(`${pinUrl}&onlyEmpty=1`, { method: 'DELETE' })).status).toBe(200);
    expect((await h.fetch(`${pinUrl}&onlyEmpty=1`, { method: 'DELETE' })).status).toBe(200);
    expect((await h.fetch(pinUrl, { method: 'PUT' })).status).toBe(409);
});

test('an active pin remains protected across a daemon restart', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const query = `draftId=${encodeURIComponent(draft)}`;
    const pinUrl = `/v1/projects/${project.id}/annotation-capture-pins/${crypto.randomUUID()}?${query}`;
    const draftUrl = `/v1/projects/${project.id}/annotation-drafts?${query}`;
    expect((await h.fetch(pinUrl, { method: 'PUT' })).status).toBe(200);
    await h.stop();
    harnesses.splice(harnesses.indexOf(h), 1);
    const restarted = await restartHarness(h);
    harnesses.push(restarted);
    expect((await restarted.fetch(draftUrl, { method: 'DELETE' })).status).toBe(409);
    expect((await restarted.fetch(pinUrl, { method: 'DELETE' })).status).toBe(200);
    expect((await restarted.fetch(draftUrl, { method: 'DELETE' })).status).toBe(200);
});

test('releasing a pin while its capture uploads is refused until the upload settles', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const pin = crypto.randomUUID();
    const service = h.daemon.services.attachments;
    service.acquireAnnotationPin(project.id, draft, pin);
    let proceed!: () => void;
    const wait = new Promise<void>(resolve => {
        proceed = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>(resolve => {
        started = resolve;
    });
    const body = (async function* () {
        started();
        await wait;
        yield png;
    })();
    const pending = service.uploadAnnotation(
        requireProject(h.store, project.id),
        draft,
        { name: 'page.png', contentType: 'image/png', body, declaredLength: png.length },
        pin
    );
    await ready;
    expect(() => service.releaseAnnotationPin(project.id, draft, pin)).toThrow();
    expect(() => service.releaseAnnotationPin(project.id, draft, pin, true)).toThrow();
    proceed();
    const image = await pending;
    expect(service.readAnnotation(project.id, draft, image.id).record.id).toBe(image.id);
    service.releaseAnnotationPin(project.id, draft, pin);
    service.discardAnnotationDraft(project.id, draft);
    expect(() => service.readAnnotation(project.id, draft, image.id)).toThrow();
});

test('simultaneous uploads using one pin reject different image bytes', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draft = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const pin = crypto.randomUUID();
    const service = h.daemon.services.attachments;
    service.acquireAnnotationPin(project.id, draft, pin);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const ready = new Promise<void>(resolve => {
        started = resolve;
    });
    const first = service.uploadAnnotation(
        requireProject(h.store, project.id),
        draft,
        {
            name: 'page.png',
            contentType: 'image/png',
            declaredLength: png.length,
            body: (async function* () {
                started();
                await gate;
                yield png;
            })(),
        },
        pin
    );
    await ready;
    const different = Buffer.from(png);
    different[different.length - 1] ^= 1;
    const second = service.uploadAnnotation(
        requireProject(h.store, project.id),
        draft,
        {
            name: 'page.png',
            contentType: 'image/png',
            declaredLength: different.length,
            body: (async function* () {
                yield different;
            })(),
        },
        pin
    );
    release();
    const image = await first;
    await expect(second).rejects.toThrow('different image');
    expect(service.readAnnotation(project.id, draft, image.id).record.id).toBe(image.id);
});

test('draft revisions reject stale writes and protect referenced images across chat binding', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const draftId = `@new-chat:${project.id}:12345678-1234-4123-8123-123456789abc`;
    const store = h.daemon.services.attachments;
    const image = await pinnedUpload(h, project.id, draftId, {
        name: 'page.png',
        contentType: 'image/png',
        body: (async function* () {
            yield png;
        })(),
        declaredLength: png.length,
    });
    const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
    const annotation = {
        version: 1 as const,
        id: 'comment',
        owner: { projectId: project.id, draftId },
        comment: 'Change this',
        page: { url: 'https://example.com', document, frame: document },
        viewport: { width: 800, height: 600 },
        target: { kind: 'regions' as const, rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
        screenshotId: image.id,
    };
    expect(store.replaceAnnotationDraft(project.id, draftId, 0, [annotation])).toEqual({
        revision: 1,
        annotations: [annotation],
    });
    expect(() => store.replaceAnnotationDraft(project.id, draftId, 0, [])).toThrow();
    expect(() => store.removeAnnotation(project.id, draftId, image.id)).toThrow();
    const chat = h.ok('chat.create', {
        projectId: project.id,
        annotationDraft: { draftId, screenshotIds: [image.id] },
    }).chat;
    const bound = { ...annotation, owner: { projectId: project.id, draftId: chat.id } };
    expect(store.annotationDraftState(project.id, draftId)).toEqual({
        revision: 2,
        annotations: [bound],
        boundChatId: chat.id,
    });
    expect(() => store.replaceAnnotationDraft(project.id, draftId, 1, [])).toThrow();
    expect(store.replaceAnnotationDraft(project.id, chat.id, 2, [])).toEqual({ revision: 3, annotations: [] });
    expect(() => store.readAnnotation(project.id, chat.id, image.id)).toThrow();
});

test('retargeting a saved annotation replaces evidence only at the current revision', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const service = h.daemon.services.attachments;
    const upload = () =>
        pinnedUpload(h, project.id, chat.id, {
            name: 'page.png',
            contentType: 'image/png',
            declaredLength: png.length,
            body: (async function* () {
                yield png;
            })(),
        });
    const original = await upload();
    const replacement = await upload();
    const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
    const comment = {
        version: 1 as const,
        id: 'comment',
        owner: { projectId: project.id, draftId: chat.id },
        comment: 'Keep this text',
        page: { url: 'https://example.com', document, frame: document },
        viewport: { width: 800, height: 600 },
        target: { kind: 'element' as const, rect: { x: 1, y: 2, width: 30, height: 40 } },
        screenshotId: original.id,
    };
    service.replaceAnnotationDraft(project.id, chat.id, 0, [comment]);
    const changed = {
        ...comment,
        target: { kind: 'element' as const, rect: { x: 100, y: 200, width: 30, height: 40 } },
        screenshotId: replacement.id,
    };
    expect(() => service.replaceAnnotationDraft(project.id, chat.id, 0, [changed])).toThrow();
    expect(service.annotationDraftState(project.id, chat.id)).toEqual({ revision: 1, annotations: [comment] });
    expect(service.readAnnotation(project.id, chat.id, original.id).record.id).toBe(original.id);
    expect(service.replaceAnnotationDraft(project.id, chat.id, 1, [changed])).toEqual({
        revision: 2,
        annotations: [changed],
    });
    expect(() => service.readAnnotation(project.id, chat.id, original.id)).toThrow();
    expect(service.readAnnotation(project.id, chat.id, replacement.id).record.id).toBe(replacement.id);
});

test('abandoned capture expires without taking an authoritative comment image', async () => {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const service = h.daemon.services.attachments;
    async function capture() {
        const pin = crypto.randomUUID();
        service.acquireAnnotationPin(project.id, chat.id, pin);
        const image = await service.uploadAnnotation(
            requireProject(h.store, project.id),
            chat.id,
            {
                name: 'page.png',
                contentType: 'image/png',
                declaredLength: png.length,
                body: (async function* () {
                    yield png;
                })(),
            },
            pin
        );
        return { pin, image };
    }
    const saved = await capture();
    const forgotten = await capture();
    const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
    service.replaceAnnotationDraft(project.id, chat.id, 0, [
        {
            version: 1,
            id: 'comment',
            owner: { projectId: project.id, draftId: chat.id },
            comment: 'Change',
            page: { url: 'https://example.com', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions', rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
            screenshotId: saved.image.id,
        },
    ]);
    const pinUrl = (pin: string) => `/v1/projects/${project.id}/annotation-capture-pins/${pin}?draftId=${chat.id}`;
    const status = async (pin: string) => (await h.fetch(`${pinUrl(pin)}&status=1`)).json();
    expect(await status(crypto.randomUUID())).toEqual({ status: 'missing' });
    expect(await status(saved.pin)).toEqual({ status: 'inactive' });
    expect(await status(forgotten.pin)).toEqual({ status: 'active' });
    const another = h.ok('chat.create', { projectId: project.id }).chat;
    expect(
        (
            await h.fetch(
                `/v1/projects/${project.id}/annotation-capture-pins/${forgotten.pin}?draftId=${another.id}&status=1`
            )
        ).status
    ).toBe(404);
    // Opening an old draft after interruption must not need another upload to expire its pin.
    h.store.db.query('UPDATE annotation_capture_pins SET touched_at = 0 WHERE pin_id = ?').run(forgotten.pin);
    expect(await status(forgotten.pin)).toEqual({ status: 'inactive' });
    expect((await h.fetch(pinUrl(saved.pin), { method: 'DELETE' })).status).toBe(200);
    const rejected = await capture();
    expect((await h.fetch(`${pinUrl(rejected.pin)}&discard=1`, { method: 'DELETE' })).status).toBe(200);
    expect(() => service.readAnnotation(project.id, chat.id, rejected.image.id)).toThrow();
    service.sweep(Date.now() + 10 * 86400000);
    expect(service.readAnnotation(project.id, chat.id, saved.image.id).record.id).toBe(saved.image.id);
    expect(() => service.readAnnotation(project.id, chat.id, forgotten.image.id)).toThrow();
    expect(() => service.acquireAnnotationPin(project.id, chat.id, forgotten.pin)).toThrow();
});
