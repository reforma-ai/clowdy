// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { NewChatDrafts } from '../../stores/NewChatDrafts';
import {
    abandonDraftCapture,
    acquireDraftCapture,
    associateDraftCapture,
    cancelDraftCapture,
    reconcileAnnotationCaptures,
    uploadDraftCapture,
} from './annotationCapture';
import { annotationDraftOf, refreshAnnotationDraft } from './composerAnnotations';

const pinId = '12345678-1234-4123-8123-123456789abc';

describe('durable annotation captures', () => {
    beforeEach(() => localStorage.clear());

    it('persists the pin before acquisition and retries an uncertain result with the same ID', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const acquire = vi
            .fn()
            .mockRejectedValueOnce(new Error('offline'))
            .mockRejectedValueOnce(new TransportError('Draft unavailable', 404))
            .mockResolvedValueOnce(undefined);
        const transport = { acquireAnnotationCapture: acquire, uploadAnnotationImage: vi.fn() };
        await expect(acquireDraftCapture(transport, 'project', key, pinId)).rejects.toThrow();
        expect(new NewChatDrafts('project').get(id)?.annotationCaptures).toEqual([pinId]);
        await expect(acquireDraftCapture(transport, 'project', key, pinId)).rejects.toThrow();
        expect(new NewChatDrafts('project').get(id)?.annotationCaptures).toEqual([pinId]);
        await acquireDraftCapture(transport, 'project', key, pinId);
        expect(acquire.mock.calls).toEqual([
            ['project', key, pinId],
            ['project', key, pinId],
            ['project', key, pinId],
        ]);
    });

    it('leaves a blank draft closable after the device refuses its first capture', async () => {
        const drafts = new NewChatDrafts('space');
        const { id } = drafts.createOrOpen(null, null);
        const key = `@new-chat:space:${id}`;
        const wireId = `@new-chat:device:${id}`;
        const acquire = vi.fn().mockRejectedValue(new TransportError('Draft unavailable', 404));
        await expect(
            acquireDraftCapture({ acquireAnnotationCapture: acquire }, 'device', key, pinId, wireId)
        ).rejects.toThrow();
        expect(acquire).toHaveBeenCalledWith('device', wireId, pinId);
        expect(drafts.beginDiscard(id)).toBe(true);
    });

    it('reconciles only definitely inactive pins after reopening, including a capture registered while status is pending', async () => {
        const drafts = new NewChatDrafts('rehydrate');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:rehydrate:${id}`;
        const pins = Array.from({ length: 5 }, () => crypto.randomUUID());
        const transport = {
            acquireAnnotationCapture: vi.fn().mockResolvedValue(undefined),
            uploadAnnotationImage: vi.fn(),
        };
        for (const pin of pins.slice(0, 4)) await acquireDraftCapture(transport, 'rehydrate', key, pin!);
        const reopened = new NewChatDrafts('rehydrate');
        let finish!: (value: 'inactive') => void;
        const status = vi.fn(async (_project: string, _draft: string, pin: string) => {
            if (pin === pins[0])
                return new Promise<'inactive'>(resolve => {
                    finish = resolve;
                });
            if (pin === pins[1]) return 'active' as const;
            if (pin === pins[2]) return 'missing' as const;
            throw new Error('offline');
        });
        const pending = reconcileAnnotationCaptures({ getAnnotationCaptureStatus: status }, 'rehydrate', key);
        await acquireDraftCapture(transport, 'rehydrate', key, pins[4]!);
        finish('inactive');
        await pending;
        expect(reopened.get(id)?.annotationCaptures).toEqual(pins.slice(1));
        expect(new NewChatDrafts('rehydrate').get(id)?.annotationCaptures).toEqual(pins.slice(1));
        expect(reopened.beginDiscard(id)).toBe(false);
    });

    it('clears a persisted inactive capture so the blank draft can be discarded', async () => {
        const drafts = new NewChatDrafts('expired');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:expired:${id}`;
        await acquireDraftCapture({ acquireAnnotationCapture: vi.fn() }, 'expired', key, pinId);
        const reopened = new NewChatDrafts('expired');
        expect(reopened.beginDiscard(id)).toBe(false);
        await reconcileAnnotationCaptures(
            { getAnnotationCaptureStatus: vi.fn().mockResolvedValue('inactive') },
            'expired',
            key
        );
        expect(reopened.beginDiscard(id)).toBe(true);
    });

    it('retains an interrupted pin until explicit abandonment is acknowledged', async () => {
        const drafts = new NewChatDrafts('abandon');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:abandon:${id}`;
        await acquireDraftCapture({ acquireAnnotationCapture: vi.fn() }, 'abandon', key, pinId);
        const release = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
        await expect(
            abandonDraftCapture({ releaseAnnotationCapture: release }, 'abandon', key, pinId)
        ).rejects.toThrow();
        expect(drafts.get(id)?.annotationCaptures).toEqual([pinId]);
        await abandonDraftCapture({ releaseAnnotationCapture: release }, 'abandon', key, pinId);
        expect(release).toHaveBeenLastCalledWith('abandon', key, pinId, true);
        expect(drafts.beginDiscard(id)).toBe(true);
    });

    it.each([false, true])('associates only the captured screenshot across binding: %s', async bindsDuringSave => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const image = { id: 'image', name: 'shot.png', mediaType: 'image/png', size: 1 };
        let state: import('../../daemon/transport').AnnotationDraftState = { revision: 0, annotations: [] };
        const transport = {
            getAnnotationDraftState: vi.fn(async () => state),
            replaceAnnotationDraftState: vi.fn(
                async (_project, _draft, next: typeof state) =>
                    (state = {
                        revision: next.revision + 1,
                        annotations: bindsDuringSave
                            ? next.annotations.map(item => ({
                                  ...item,
                                  owner: { ...item.owner, draftId: 'bound-chat' },
                              }))
                            : next.annotations,
                    })
            ),
            releaseAnnotationCapture: vi.fn().mockResolvedValue(undefined),
            acquireAnnotationCapture: vi.fn().mockResolvedValue(undefined),
            uploadAnnotationImage: vi.fn().mockResolvedValue(image),
            getAnnotationCapture: vi.fn().mockResolvedValue(image),
        };
        await expect(
            uploadDraftCapture(transport, 'project', key, pinId, new File(['x'], 'shot.png'))
        ).rejects.toThrow();
        await acquireDraftCapture(transport, 'project', key, pinId);
        const uploaded = await uploadDraftCapture(transport, 'project', key, pinId, new File(['x'], 'shot.png'));
        const document = { kind: 'opaque' as const, generation: '12345678-1234-4123-8123-123456789abc' };
        const comment = {
            version: 1 as const,
            id: 'comment',
            owner: { projectId: 'project', draftId: key },
            comment: 'change',
            page: { url: 'https://example.com', document, frame: document },
            viewport: { width: 800, height: 600 },
            target: { kind: 'regions' as const, rects: [{ x: 1, y: 2, width: 3, height: 4 }] },
            screenshotId: 'image',
        };
        expect(
            await associateDraftCapture(transport, 'project', key, pinId, { ...uploaded, id: 'wrong' }, comment)
        ).toBe(false);
        expect(
            await associateDraftCapture(
                transport,
                'project',
                key,
                pinId,
                { ...uploaded, id: 'wrong' },
                { ...comment, screenshotId: 'wrong' }
            )
        ).toBe(false);
        expect(await associateDraftCapture(transport, 'project', key, pinId, uploaded, comment)).toBe(true);
        expect(await associateDraftCapture(transport, 'project', key, pinId, uploaded, comment)).toBe(true);
        expect(annotationDraftOf(key)).toMatchObject({
            annotations: bindsDuringSave ? [] : [comment],
            annotationCaptures: [],
        });
    });

    it('retries an uncertain cancellation after reopening with the same pin', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        const acquire = { acquireAnnotationCapture: vi.fn(), uploadAnnotationImage: vi.fn() };
        await acquireDraftCapture(acquire, 'project', key, pinId);
        const cancel = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
        await expect(cancelDraftCapture({ cancelAnnotationCapture: cancel }, 'project', key, pinId)).rejects.toThrow();
        const reopened = new NewChatDrafts('project');
        expect(reopened.get(id)?.annotationCaptures).toEqual([pinId]);
        await cancelDraftCapture({ cancelAnnotationCapture: cancel }, 'project', key, pinId);
        expect(reopened.get(id)?.annotationCaptures).toEqual([]);
        expect(cancel.mock.calls).toEqual([
            ['project', key, pinId],
            ['project', key, pinId],
        ]);
    });

    it('keeps a capture when the daemon refuses cancellation', async () => {
        const drafts = new NewChatDrafts('project');
        const id = drafts.createOrOpen(null, null).id;
        const key = `@new-chat:project:${id}`;
        await acquireDraftCapture({ acquireAnnotationCapture: vi.fn() }, 'project', key, pinId);
        await expect(
            cancelDraftCapture(
                { cancelAnnotationCapture: vi.fn().mockRejectedValue(new Error('image exists')) },
                'project',
                key,
                pinId
            )
        ).rejects.toThrow();
        expect(drafts.get(id)?.annotationCaptures).toEqual([pinId]);
    });
});

it('does not overwrite a newer collection when an older refresh completes', async () => {
    const { deleteDraftAnnotation } = await import('./composerAnnotations');
    const drafts = new NewChatDrafts('race-project');
    const id = drafts.createOrOpen(null, null).id;
    const key = `@new-chat:race-project:${id}`;
    const old = { revision: 0, annotations: [] };
    const newer = { revision: 1, annotations: [] };
    let finish!: (state: typeof old) => void;
    const transport = {
        getAnnotationDraftState: vi
            .fn()
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        finish = resolve;
                    })
            )
            .mockResolvedValue(newer),
        replaceAnnotationDraftState: vi.fn().mockRejectedValue(new Error('Draft changed')),
    };
    const pending = refreshAnnotationDraft(transport, 'race-project', key);
    expect(await refreshAnnotationDraft(transport, 'race-project', key)).toEqual(newer);
    finish(old);
    expect(await pending).toEqual(newer);
    await expect(deleteDraftAnnotation(transport, 'race-project', key, old, 'comment')).rejects.toThrow(
        'Draft changed'
    );
    expect(transport.replaceAnnotationDraftState).toHaveBeenCalledWith('race-project', key, old);
});

it('uses the new device revision when a draft changes device after its comments were removed', async () => {
    const { id } = new NewChatDrafts('switch-space').createOrOpen(null, null);
    const key = `@new-chat:switch-space:${id}`;
    const local = { getAnnotationDraftState: vi.fn().mockResolvedValue({ revision: 2, annotations: [] }) };
    const remote = { getAnnotationDraftState: vi.fn().mockResolvedValue({ revision: 0, annotations: [] }) };
    await refreshAnnotationDraft(local, 'switch-space', key);
    expect(await refreshAnnotationDraft(remote, 'switch-device', key, `@new-chat:switch-device:${id}`)).toEqual({
        revision: 0,
        annotations: [],
    });
});
