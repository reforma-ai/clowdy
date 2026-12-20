import {
    annotationDraftOf,
    beginAnnotationCapture,
    mirrorAnnotationState,
    setAnnotationDraft,
} from './composerAnnotations';

import type { Attachment, BrowserAnnotation, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

type CaptureTransport = Pick<Transport, 'acquireAnnotationCapture' | 'uploadAnnotationImage'>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Persist the pin ID first. On uncertainty, retry this call with the same ID. */
export async function acquireDraftCapture(
    transport: CaptureTransport,
    projectId: ProjectId,
    draftKey: string,
    pinId: string
): Promise<void> {
    if (!uuid.test(pinId)) throw new Error('Capture ID must be a UUID');
    if (!annotationDraftOf(draftKey).annotationCaptures?.includes(pinId) && !beginAnnotationCapture(draftKey, pinId))
        throw new Error('Could not save capture');
    await transport.acquireAnnotationCapture(projectId, draftKey, pinId);
}

/** The daemon checks the active pin. A failed or uncertain upload leaves the pin held. */
export async function uploadDraftCapture(
    transport: CaptureTransport,
    projectId: ProjectId,
    draftKey: string,
    pinId: string,
    image: File
): Promise<Attachment> {
    if (!annotationDraftOf(draftKey).annotationCaptures?.includes(pinId)) throw new Error('Capture is not saved');
    return transport.uploadAnnotationImage(projectId, draftKey, pinId, image);
}

/** Cancellation is safe only before an image exists; the same pin ID makes uncertain retries idempotent. */
export async function cancelDraftCapture(
    transport: Pick<Transport, 'cancelAnnotationCapture'>,
    projectId: ProjectId,
    draftKey: string,
    pinId: string
): Promise<void> {
    if (!uuid.test(pinId)) throw new Error('Capture ID must be a UUID');
    await transport.cancelAnnotationCapture(projectId, draftKey, pinId);
    const draft = annotationDraftOf(draftKey);
    if (
        draft.annotationCaptures?.includes(pinId) &&
        !setAnnotationDraft(draftKey, {
            ...draft,
            annotationCaptures: draft.annotationCaptures.filter(id => id !== pinId),
        })
    )
        throw new Error('Could not save capture cancellation');
}

/** Install the authoritative reference before releasing the upload pin. */
export async function associateDraftCapture(
    transport: Pick<
        Transport,
        'getAnnotationCapture' | 'getAnnotationDraftState' | 'replaceAnnotationDraftState' | 'releaseAnnotationCapture'
    >,
    projectId: ProjectId,
    draftKey: string,
    pinId: string,
    image: Attachment,
    annotation: BrowserAnnotation
): Promise<boolean> {
    if (image.id !== annotation.screenshotId) return false;
    const current = await transport.getAnnotationDraftState(projectId, draftKey);
    const stored = current.annotations.find(item => item.id === annotation.id);
    let next = current;
    if (stored?.screenshotId !== image.id) {
        if (stored || !annotationDraftOf(draftKey).annotationCaptures?.includes(pinId)) return false;
        const authoritative = await transport.getAnnotationCapture(projectId, draftKey, pinId);
        if (!authoritative || authoritative.id !== image.id) return false;
        next = await transport.replaceAnnotationDraftState(projectId, draftKey, {
            revision: current.revision,
            annotations: [...current.annotations, annotation],
        });
    }
    await transport.releaseAnnotationCapture(projectId, draftKey, pinId);
    mirrorAnnotationState(draftKey, next);
    const draft = annotationDraftOf(draftKey);
    return setAnnotationDraft(draftKey, {
        ...draft,
        annotationCaptures: draft.annotationCaptures?.filter(id => id !== pinId),
    });
}

/** Explicitly abandon a capture, including an uploaded image that never became a comment. */
export async function abandonDraftCapture(
    transport: Pick<Transport, 'releaseAnnotationCapture'>,
    projectId: ProjectId,
    draftKey: string,
    pinId: string
): Promise<void> {
    if (!uuid.test(pinId)) throw new Error('Capture ID must be a UUID');
    await transport.releaseAnnotationCapture(projectId, draftKey, pinId, true);
    const draft = annotationDraftOf(draftKey);
    if (
        draft.annotationCaptures?.includes(pinId) &&
        !setAnnotationDraft(draftKey, {
            ...draft,
            annotationCaptures: draft.annotationCaptures.filter(id => id !== pinId),
        })
    )
        throw new Error('Could not save capture cancellation');
}

/** A tombstoned pin cannot be revived. Missing and unreachable pins may still be in flight. */
export async function reconcileAnnotationCaptures(
    transport: Pick<Transport, 'getAnnotationCaptureStatus'>,
    projectId: ProjectId,
    draftKey: string
): Promise<void> {
    const pins = annotationDraftOf(draftKey).annotationCaptures ?? [];
    if (!pins.length) return;
    const inactive = new Set<string>();
    await Promise.all(
        pins.map(async pin => {
            try {
                if ((await transport.getAnnotationCaptureStatus(projectId, draftKey, pin)) === 'inactive')
                    inactive.add(pin);
            } catch {
                // Keep the local pin when the daemon cannot establish its status.
            }
        })
    );
    if (!inactive.size) return;
    const current = annotationDraftOf(draftKey);
    const remaining = current.annotationCaptures?.filter(pin => !inactive.has(pin));
    if (
        remaining?.length !== current.annotationCaptures?.length &&
        !setAnnotationDraft(draftKey, { ...current, annotationCaptures: remaining })
    )
        throw new Error('Could not save capture status');
}
