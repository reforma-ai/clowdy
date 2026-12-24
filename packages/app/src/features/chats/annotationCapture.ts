import { TransportError } from '../../daemon/transport';
import {
    annotationDraftOf,
    beginAnnotationCapture,
    mirrorAnnotationState,
    setAnnotationDraft,
} from './composerAnnotations';

import type { Attachment, BrowserAnnotation, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function forgetCapture(draftKey: string, pinId: string): boolean {
    const draft = annotationDraftOf(draftKey);
    return (
        !draft.annotationCaptures?.includes(pinId) ||
        setAnnotationDraft(draftKey, {
            ...draft,
            annotationCaptures: draft.annotationCaptures.filter(id => id !== pinId),
        })
    );
}

/** Persist the pin ID first. On uncertainty, retry this call with the same ID. */
export async function acquireDraftCapture(
    transport: Pick<Transport, 'acquireAnnotationCapture'>,
    projectId: ProjectId,
    draftKey: string,
    pinId: string,
    draftId = draftKey
): Promise<void> {
    if (!uuid.test(pinId)) throw new Error('Capture ID must be a UUID');
    const alreadySaved = annotationDraftOf(draftKey).annotationCaptures?.includes(pinId);
    if (!alreadySaved && !beginAnnotationCapture(draftKey, pinId)) throw new Error('Could not save capture');
    try {
        await transport.acquireAnnotationCapture(projectId, draftId, pinId);
    } catch (error) {
        // A refused retry cannot establish the outcome of an earlier attempt with this pin.
        if (
            !alreadySaved &&
            error instanceof TransportError &&
            (error.outcome === 'not_started' || (!error.outcome && [400, 401, 403, 404].includes(error.status ?? 0)))
        )
            forgetCapture(draftKey, pinId);
        throw error;
    }
}

/** The daemon checks the active pin. A failed or uncertain upload leaves the pin held. */
export async function uploadDraftCapture(
    transport: Pick<Transport, 'uploadAnnotationImage'>,
    projectId: ProjectId,
    draftKey: string,
    pinId: string,
    image: File,
    draftId = draftKey
): Promise<Attachment> {
    if (!annotationDraftOf(draftKey).annotationCaptures?.includes(pinId)) throw new Error('Capture is not saved');
    return transport.uploadAnnotationImage(projectId, draftId, pinId, image);
}

/** Cancellation is safe only before an image exists; the same pin ID makes uncertain retries idempotent. */
export async function cancelDraftCapture(
    transport: Pick<Transport, 'cancelAnnotationCapture'>,
    projectId: ProjectId,
    draftKey: string,
    pinId: string,
    draftId = draftKey
): Promise<void> {
    if (!uuid.test(pinId)) throw new Error('Capture ID must be a UUID');
    await transport.cancelAnnotationCapture(projectId, draftId, pinId);
    if (!forgetCapture(draftKey, pinId)) throw new Error('Could not save capture cancellation');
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
    annotation: BrowserAnnotation,
    draftId = draftKey
): Promise<boolean> {
    if (image.id !== annotation.screenshotId) return false;
    const current = await transport.getAnnotationDraftState(projectId, draftId);
    const stored = current.annotations.find(item => item.id === annotation.id);
    let next = current;
    if (stored?.screenshotId !== image.id) {
        if (stored || !annotationDraftOf(draftKey).annotationCaptures?.includes(pinId)) return false;
        const authoritative = await transport.getAnnotationCapture(projectId, draftId, pinId);
        if (!authoritative || authoritative.id !== image.id) return false;
        next = await transport.replaceAnnotationDraftState(projectId, draftId, {
            revision: current.revision,
            annotations: [...current.annotations, annotation],
        });
    }
    await transport.releaseAnnotationCapture(projectId, draftId, pinId);
    // Binding may have happened after the check. The replacement names the draft or chat it actually updated.
    const owner = next.annotations.find(item => item.id === annotation.id)?.owner.draftId;
    const boundChatId = current.boundChatId ?? (owner !== draftId ? owner : undefined);
    mirrorAnnotationState(draftKey, boundChatId ? { ...next, boundChatId } : next, draftId);
    return forgetCapture(draftKey, pinId);
}

/** Explicitly abandon a capture, including an uploaded image that never became a comment. */
export async function abandonDraftCapture(
    transport: Pick<Transport, 'releaseAnnotationCapture'>,
    projectId: ProjectId,
    draftKey: string,
    pinId: string,
    draftId = draftKey
): Promise<void> {
    if (!uuid.test(pinId)) throw new Error('Capture ID must be a UUID');
    await transport.releaseAnnotationCapture(projectId, draftId, pinId, true);
    if (!forgetCapture(draftKey, pinId)) throw new Error('Could not save capture cancellation');
}

/** A tombstoned pin cannot be revived. Missing and unreachable pins may still be in flight. */
export async function reconcileAnnotationCaptures(
    transport: Pick<Transport, 'getAnnotationCaptureStatus'>,
    projectId: ProjectId,
    draftKey: string,
    draftId = draftKey
): Promise<void> {
    const pins = annotationDraftOf(draftKey).annotationCaptures ?? [];
    if (!pins.length) return;
    const inactive = new Set<string>();
    await Promise.all(
        pins.map(async pin => {
            try {
                if ((await transport.getAnnotationCaptureStatus(projectId, draftId, pin)) === 'inactive')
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
