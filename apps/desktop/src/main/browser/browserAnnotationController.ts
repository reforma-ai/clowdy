import { randomUUID } from 'node:crypto';
import { browserAnnotationSchema, MAX_BROWSER_COMMENTS, MAX_BROWSER_URL_CHARS } from '@clowdy/protocol';

import { annotationGuestScript } from './browserAnnotationGuest';
import { captureAnnotationImage } from './browserAnnotationImage';

import type { BrowserAnnotation, BrowserDocument } from '@clowdy/protocol';
import type { MouseInputEvent, WebContents } from 'electron';
import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationPosition,
    BrowserAnnotationResult,
} from '../../shared/browserAnnotation';
import type { AnnotationGuestPoint, AnnotationGuestPointer } from './browserAnnotationGuest';

const WORLD_ID = 771;
type Session = {
    contents: WebContents;
    accent: string;
    tabId: string;
    owner: string;
    sessionId?: string;
    document: BrowserDocument;
    valid: () => boolean;
    visible: () => boolean;
    pointerPosition?: () => AnnotationGuestPoint | undefined;
    captured: Map<number, BrowserAnnotation['target']>;
    markers: Set<string>;
    suspended?: boolean;
    unconfirmedSpace?: ReturnType<typeof setTimeout>;
    dragging?: boolean;
    moveQueued?: boolean;
    markerHover?: NonNullable<BrowserAnnotationResult['markerHover']>;
    hoverEpoch?: number;
    pendingId?: string;
    editingId?: string;
    modalPointerDown?: boolean;
    editor?: boolean;
    capturing?: boolean;
    outsidePending?: boolean;
    swallowUp?: boolean;
    result?: BrowserAnnotationResult;
};

function validPosition(value: BrowserAnnotationPosition | null | undefined): value is BrowserAnnotationPosition {
    return (
        !!value &&
        [value.x, value.y, value.viewport?.width, value.viewport?.height].every(Number.isFinite) &&
        value.viewport.width > 0 &&
        value.viewport.height > 0
    );
}

export function parseAnnotationCommand(value: unknown): BrowserAnnotationCommand {
    if (!value || typeof value !== 'object') throw new Error('Invalid annotation command');
    const input = value as Record<string, unknown>;
    const { type, owner, tabId } = input;
    if (typeof owner !== 'string' || !owner || owner.length > 200 || typeof tabId !== 'string' || tabId.length > 128)
        throw new Error('Invalid annotation owner');
    if (
        type === 'position' &&
        typeof input.annotationId === 'string' &&
        input.annotationId.length > 0 &&
        input.annotationId.length <= 200
    )
        return { type, owner, tabId, annotationId: input.annotationId };
    if (type === 'start' || type === 'stop') {
        if (input.sessionId !== undefined && (typeof input.sessionId !== 'string' || input.sessionId.length > 100))
            throw new Error('Invalid annotation session');
        return { type, owner, tabId, ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}) };
    }
    if (type === 'poll' || type === 'dismiss') return { type, owner, tabId };
    if (type === 'editor') {
        if (input.annotationId === undefined) return { type, owner, tabId };
        if (typeof input.annotationId === 'string' && input.annotationId.length > 0 && input.annotationId.length <= 200)
            return { type, owner, tabId, annotationId: input.annotationId };
    }
    if (type === 'select') {
        if (input.sequence === undefined) return { type, owner, tabId };
        if (typeof input.sequence === 'number' && Number.isSafeInteger(input.sequence) && input.sequence > 0)
            return { type, owner, tabId, sequence: input.sequence };
    }
    if (
        type === 'bind' &&
        typeof input.sequence === 'number' &&
        Number.isSafeInteger(input.sequence) &&
        input.sequence > 0 &&
        typeof input.annotationId === 'string' &&
        input.annotationId.length <= 200
    )
        return { type, owner, tabId, sequence: input.sequence, annotationId: input.annotationId };
    if (type === 'markers' && Array.isArray(input.markers) && input.markers.length <= MAX_BROWSER_COMMENTS) {
        const markers = input.markers.map(marker => browserAnnotationSchema.parse(marker));
        if (markers.some(marker => marker.owner.draftId !== owner)) throw new Error('Invalid annotation owner');
        const { sequence, annotationId } = input;
        if (sequence === undefined && annotationId === undefined) return { type, owner, tabId, markers };
        if (
            typeof sequence === 'number' &&
            Number.isSafeInteger(sequence) &&
            sequence > 0 &&
            typeof annotationId === 'string' &&
            markers.some(marker => marker.id === annotationId)
        )
            return { type, owner, tabId, markers, sequence, annotationId };
    }
    throw new Error('Invalid annotation command');
}

/** Window-local annotation session. Only fixed code runs in the guest isolated world. */
export class BrowserAnnotationController {
    #session?: Session;
    #tail: Promise<unknown> = Promise.resolve();
    #generation = 0;
    #requested?: { tabId: string; owner: string; sessionId?: string };
    #documents = new WeakMap<WebContents, BrowserDocument>();

    constructor(
        private readonly notify?: (event: BrowserAnnotationEvent) => void,
        private readonly darkTheme = () => false
    ) {}
    #accent() {
        return this.darkTheme() ? '#8c8afa' : '#6d6af8';
    }
    #syncTheme(session: Session) {
        const accent = this.#accent();
        if (session.accent !== accent) {
            session.accent = accent;
            this.#queue(session, annotationGuestScript('theme', accent));
        }
    }

    #liveDocument(session: Session): boolean {
        return (
            session.valid() &&
            !session.contents.isDestroyed() &&
            this.#documents.get(session.contents) === session.document
        );
    }

    #publish(session: Session, result: BrowserAnnotationResult): void {
        if (
            !result.selection &&
            !result.markerId &&
            result.markerHover === undefined &&
            !result.reason &&
            result.suspended === undefined &&
            !result.outsideClick
        )
            return;
        if (this.notify)
            this.notify({
                owner: session.owner,
                tabId: session.tabId,
                ...(session.sessionId ? { sessionId: session.sessionId } : {}),
                result,
            });
        else session.result = { ...session.result, ...result };
    }

    #setMarkerHover(session: Session, value: unknown): void {
        if (this.#session !== session) return;
        const candidate = value as BrowserAnnotationResult['markerHover'];
        const marker =
            !session.editor &&
            !session.dragging &&
            !session.suspended &&
            candidate &&
            session.markers.has(candidate.id) &&
            validPosition(candidate.position)
                ? candidate
                : undefined;
        if (JSON.stringify(marker) === JSON.stringify(session.markerHover)) return;
        session.markerHover = marker;
        this.#publish(session, { markerHover: marker ?? null });
    }

    #queue(
        session: Session,
        code: string,
        onSettled?: () => void,
        // A function decides from the guest's answer that a handle drag changed the open comment's selection.
        committed: boolean | ((value: unknown) => boolean) = false,
        hoverEpoch?: number,
        onResult?: (value: unknown) => void
    ): void {
        this.#tail = this.#tail
            .catch(() => undefined)
            .then(async () => {
                // All operations accepted before a chat-only switch run before its queued stop.
                // A changed document or tab can never receive the old native gesture.
                if (!this.#liveDocument(session)) {
                    if (committed === true) this.#publish(session, { active: true, reason: 'capture-changed' });
                    return;
                }
                const result = await this.#run(session, code);
                onResult?.(result);
                if (hoverEpoch !== undefined && hoverEpoch === (session.hoverEpoch ?? 0))
                    this.#setMarkerHover(session, result);
                const retarget = typeof committed === 'function';
                if (retarget && committed(result)) {
                    session.capturing = true;
                    try {
                        const captured = await this.#captureCommitted(session, true);
                        session.capturing = false;
                        this.#publish(session, {
                            ...captured,
                            ...(session.outsidePending ? { outsideClick: true } : {}),
                        });
                    } catch {
                        // The editor stays open with the selection and screenshot it had before the drag.
                        session.capturing = false;
                        await this.#run(session, annotationGuestScript('revert'));
                        this.#publish(session, {
                            active: true,
                            reason: 'retarget-failed',
                            ...(session.outsidePending ? { outsideClick: true } : {}),
                        });
                    }
                    session.outsidePending = false;
                } else if (committed === true) {
                    try {
                        const result = await this.#captureCommitted(session);
                        session.capturing = false;
                        this.#publish(session, {
                            ...result,
                            ...(session.outsidePending ? { outsideClick: true } : {}),
                        });
                        session.outsidePending = false;
                    } catch (error) {
                        session.capturing = false;
                        session.outsidePending = false;
                        session.editor = false;
                        await this.#run(session, annotationGuestScript('dismiss', session.pointerPosition?.()));
                        const message = error instanceof Error ? error.message : '';
                        this.#publish(session, {
                            active: true,
                            reason: message.includes('too large')
                                ? 'capture-too-large'
                                : message.includes('changed') || message.includes('anchor')
                                  ? 'capture-changed'
                                  : 'unavailable',
                        });
                    }
                }
            })
            .catch(() => {
                this.#publish(session, { active: false, reason: 'unavailable' });
                if (this.#session === session) this.stop();
            })
            .finally(onSettled);
    }

    /** Only native pointer input reaches selection actions. Ordinary site hover still receives mouse motion. */
    pointer(contents: WebContents, input: MouseInputEvent, fit: number): boolean {
        const session = this.#session;
        if (!session || session.contents !== contents || !session.valid()) return false;
        if (input.type !== 'mouseMove') {
            session.hoverEpoch = (session.hoverEpoch ?? 0) + 1;
            this.#setMarkerHover(session, null);
        }
        if (session.swallowUp && input.type === 'mouseUp') {
            session.swallowUp = false;
            session.modalPointerDown = false;
            return true;
        }
        if (session.editor) {
            if (session.capturing) {
                if (input.type === 'mouseDown') {
                    session.swallowUp = true;
                    session.outsidePending = true;
                }
                return true;
            }
            const phase =
                input.type === 'mouseDown'
                    ? 'down'
                    : input.type === 'mouseUp'
                      ? 'up'
                      : input.type === 'mouseMove'
                        ? 'move'
                        : null;
            const scale = contents.getZoomFactor() * fit;
            if (
                !phase ||
                !Number.isFinite(scale) ||
                scale <= 0 ||
                !Number.isFinite(input.x) ||
                !Number.isFinite(input.y)
            )
                return true;
            if (phase === 'move' && session.moveQueued) return true;
            if (phase === 'move') session.moveQueued = true;
            if (phase === 'down') session.modalPointerDown = true;
            if (phase === 'up') session.modalPointerDown = false;
            const data: AnnotationGuestPointer & { id?: string } = {
                phase,
                x: input.x / scale,
                y: input.y / scale,
                visualScale: 1 / scale,
                button: input.button === 'right' ? 2 : input.button === 'middle' ? 1 : 0,
                id: session.editingId ?? session.pendingId,
            };
            this.#queue(
                session,
                annotationGuestScript('dragPin', data),
                phase === 'move'
                    ? () => {
                          session.moveQueued = false;
                      }
                    : undefined,
                // Releasing a handle that changed the selection captures it in this same serialized operation.
                phase === 'up' ? value => value === 'changed' : false,
                undefined,
                value => {
                    if (phase === 'down' && value !== true && session.editor) {
                        if (session.modalPointerDown) session.swallowUp = true;
                        this.#publish(session, { outsideClick: true });
                    }
                }
            );
            return true;
        }
        this.#syncTheme(session);
        const phase =
            input.type === 'mouseDown'
                ? 'down'
                : input.type === 'mouseUp'
                  ? 'up'
                  : input.type === 'mouseMove'
                    ? 'move'
                    : null;
        if (!phase) return !session.suspended && input.type === 'contextMenu';
        if (session.suspended && phase !== 'move') return false;
        if (phase === 'down') session.dragging = input.button === 'left';
        const drag = session.dragging;
        if (phase === 'up') {
            session.dragging = false;
            if (!drag) return true;
        }
        if (phase === 'move' && session.moveQueued) return !session.suspended && !!drag;
        const scale = contents.getZoomFactor() * fit;
        if (!Number.isFinite(scale) || scale <= 0 || !Number.isFinite(input.x) || !Number.isFinite(input.y))
            return true;
        if (phase === 'move') session.moveQueued = true;
        if (phase === 'up' && drag && !session.suspended) {
            session.editor = true;
            session.capturing = true;
        }
        this.#queue(
            session,
            annotationGuestScript('pointer', {
                phase,
                x: input.x / scale,
                y: input.y / scale,
                visualScale: 1 / scale,
                button: input.button === 'right' ? 2 : input.button === 'middle' ? 1 : 0,
            }),
            phase === 'move'
                ? () => {
                      session.moveQueued = false;
                  }
                : undefined,
            phase === 'up' && !!drag && !session.suspended,
            phase === 'move' ? (session.hoverEpoch ?? 0) : undefined
        );
        // Drag motion is withheld while the selection is in progress; ordinary hover is not.
        return !session.suspended && (phase !== 'move' || !!drag);
    }

    /**
     * Space pressed while the app window has the keyboard. The caller moves the keyboard into the page, where
     * macOS delivers the release only after a press the page saw: an auto-repeat confirms the hold, and a tap
     * released before the first repeat is released after `releaseAfter` ms instead.
     */
    spaceFromWindow(contents: WebContents, releaseAfter: number): boolean {
        const session = this.#session;
        if (
            !session ||
            session.contents !== contents ||
            session.editor ||
            !session.visible() ||
            !session.pointerPosition?.()
        )
            return false;
        if (!this.space(contents, true)) return false;
        const timer = setTimeout(() => {
            if (this.#session === session && session.unconfirmedSpace === timer) this.space(contents, false);
        }, releaseAfter);
        session.unconfirmedSpace = timer;
        return true;
    }

    space(contents: WebContents, down: boolean): boolean {
        const session = this.#session;
        if (!session || session.contents !== contents || !session.valid()) return false;
        clearTimeout(session.unconfirmedSpace);
        session.unconfirmedSpace = undefined;
        if (session.editor) return true;
        if (session.suspended !== down) {
            session.suspended = down;
            session.hoverEpoch = (session.hoverEpoch ?? 0) + 1;
            this.#setMarkerHover(session, null);
            session.dragging = false;
            this.#queue(
                session,
                annotationGuestScript(
                    'space',
                    down ? true : { held: false, point: session.pointerPosition?.() ?? null }
                )
            );
            this.#publish(session, { suspended: down });
        }
        return true;
    }

    resetDocument(contents: WebContents): void {
        this.#documents.delete(contents);
        if (this.#session?.contents === contents || !this.#session) this.stop();
    }

    stop(): void {
        this.#generation++;
        this.#requested = undefined;
        const session = this.#session;
        this.#session = undefined;
        if (session) {
            clearTimeout(session.unconfirmedSpace);
            this.#tail = this.#tail
                .catch(() => undefined)
                .then(() => this.#run(session, annotationGuestScript('stop')))
                .catch(() => undefined);
        }
    }

    stopUnlessOwner(chatId: string | null): void {
        const requested = this.#requested;
        if (requested && (chatId === null ? !requested.owner.startsWith('@new-chat:') : requested.owner !== chatId))
            this.stop();
    }

    stopUnless(tabId: string | null, allowed: boolean): void {
        if (this.#requested && (!allowed || this.#requested.tabId !== tabId)) this.stop();
    }

    async #run(session: Session, code: string): Promise<unknown> {
        if (session.contents.isDestroyed()) return undefined;
        return session.contents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }]);
    }

    command(
        command: BrowserAnnotationCommand,
        target?: {
            contents: WebContents;
            valid: () => boolean;
            visible: () => boolean;
            pointerPosition?: () => AnnotationGuestPoint | undefined;
        }
    ): Promise<BrowserAnnotationResult> {
        const same =
            this.#requested?.tabId === command.tabId &&
            this.#requested.owner === command.owner &&
            (!('sessionId' in command) || !command.sessionId || command.sessionId === this.#requested.sessionId);
        if (command.type === 'stop') {
            if (same) this.stop();
            return this.#tail.then(() => ({ active: false }));
        }
        if (command.type === 'start' && !same) {
            this.stop();
            this.#requested = { tabId: command.tabId, owner: command.owner, sessionId: command.sessionId };
        } else if (!same) return Promise.resolve({ active: false });
        const generation = this.#generation;
        const work = this.#tail
            .catch(() => undefined)
            .then(async () => {
                if (generation !== this.#generation) return { active: false };
                if (command.type === 'start') {
                    if (!target?.valid()) return { active: false };
                    if (!this.#session) {
                        const contents = target.contents;
                        const url = URL.parse(contents.getURL());
                        if (!url || !['http:', 'https:', 'file:'].includes(url.protocol)) return { active: false };
                        const document =
                            this.#documents.get(contents) ??
                            (url.protocol === 'file:'
                                ? { kind: 'local-file' as const, generation: randomUUID() }
                                : { kind: 'site' as const, origin: url.origin, generation: randomUUID() });
                        this.#documents.set(contents, document);
                        const session: Session = {
                            ...target,
                            tabId: command.tabId,
                            owner: command.owner,
                            sessionId: command.sessionId,
                            document,
                            accent: this.#accent(),
                            captured: new Map(),
                            markers: new Set(),
                        };
                        this.#session = session;
                        try {
                            await this.#run(session, annotationGuestScript('install', session.accent));
                            this.#check(session);
                        } catch (error) {
                            if (this.#session === session) this.stop();
                            throw error;
                        }
                    }
                }
                const session = this.#session;
                if (!session || !this.#matches(command, session) || !session.valid()) return { active: false };
                if (command.type === 'position') {
                    this.#syncTheme(session);
                    const id = command.annotationId;
                    if (session.pendingId !== id && !session.markers.has(id)) return { active: true };
                    const position = (await this.#run(session, annotationGuestScript('position', id))) as
                        | BrowserAnnotationPosition
                        | null
                        | undefined;
                    this.#check(session);
                    if (position === null) return { active: true, position };
                    if (validPosition(position)) return { active: true, position };
                    return { active: true };
                }
                if (command.type === 'bind') {
                    if (!session.captured.has(command.sequence)) throw new Error('Unknown annotation selection');
                    const bound = await this.#run(
                        session,
                        annotationGuestScript('bind', { id: command.annotationId, sequence: command.sequence })
                    );
                    if (bound !== true) throw new Error('Selection anchor is no longer available');
                    this.#check(session);
                }
                if (command.type === 'editor') {
                    session.editor = true;
                    this.#setMarkerHover(session, null);
                    session.suspended = false;
                    const id =
                        command.annotationId && session.markers.has(command.annotationId)
                            ? command.annotationId
                            : session.editingId;
                    session.editingId = id;
                    await this.#run(session, annotationGuestScript('editor', id));
                    this.#publish(session, { suspended: false });
                }
                if (command.type === 'select' && session.editor) {
                    if (command.sequence !== undefined && !session.captured.has(command.sequence))
                        throw new Error('Unknown annotation selection');
                    await this.#run(session, annotationGuestScript('select', command.sequence ?? null));
                }
                if (command.type === 'dismiss') {
                    session.editor = false;
                    session.pendingId = undefined;
                    session.editingId = undefined;
                    await this.#run(session, annotationGuestScript('dismiss', session.pointerPosition?.()));
                }
                if (command.type === 'markers') {
                    const markers = command.markers
                        .filter(marker => marker.page.document.generation === session.document.generation)
                        .map(marker => ({
                            id: marker.id,
                            target: marker.target,
                            ...(marker.id === command.annotationId &&
                            command.sequence !== undefined &&
                            JSON.stringify(session.captured.get(command.sequence)) === JSON.stringify(marker.target)
                                ? { sequence: command.sequence }
                                : {}),
                        }));
                    await this.#run(session, annotationGuestScript('markers', markers));
                    this.#check(session);
                    session.markers = new Set(markers.map(marker => marker.id));
                    if (session.markerHover && !session.markers.has(session.markerHover.id))
                        this.#setMarkerHover(session, null);
                }
                if (command.type !== 'poll') return { active: true };
                // Poll is delivery-only compatibility for an isolated fixture without a notifier.
                const result = session.result;
                session.result = undefined;
                return result ?? { active: true };
            });
        this.#tail = work;
        return work;
    }

    /** Runs in the same serialized operation as native pointer-up, before any later guest input. */
    async #captureCommitted(session: Session, retarget = false): Promise<BrowserAnnotationResult> {
        if (!this.#liveDocument(session) || !session.visible()) throw new Error('Page changed during capture');
        const result = await this.#run(session, annotationGuestScript('poll'));
        if (!result || typeof result !== 'object') return { active: true };
        const { selection, markerId, markerAnchor, reason } = result as {
            selection?: Record<string, unknown>;
            markerId?: unknown;
            markerAnchor?: BrowserAnnotationResult['markerAnchor'];
            reason?: unknown;
        };
        const response: BrowserAnnotationResult = {
            active: true,
            ...(reason === 'sensitive-surface' ? { reason } : {}),
            ...(typeof markerId === 'string' && session.markers.has(markerId)
                ? { markerId, ...(validPosition(markerAnchor) ? { markerAnchor } : {}) }
                : {}),
        };
        // A retarget keeps the open editor and the comment it edits.
        if (!retarget) {
            session.editor = !!response.markerId || !!selection;
            session.editingId = response.markerId;
        }
        if (!selection || typeof selection.sequence !== 'number' || !Number.isSafeInteger(selection.sequence)) {
            if (retarget) throw new Error('Selection changed before capture');
            return response;
        }
        const sequence = selection.sequence;
        const page = {
            url: session.contents.getURL().slice(0, MAX_BROWSER_URL_CHARS),
            title: session.contents.getTitle().slice(0, 512),
            document: session.document,
            frame: session.document,
        };
        const parsed = browserAnnotationSchema.safeParse({
            version: 1,
            id: 'pending',
            owner: { projectId: 'pending', draftId: session.owner },
            comment: 'pending',
            page,
            viewport: selection.viewport,
            target: selection.target,
            screenshotId: 'pending',
        });
        if (!parsed.success) throw new Error('Invalid browser selection');
        const { viewport, target: selected } = parsed.data;
        const checkDocument = () => {
            if (
                !session.valid() ||
                !session.visible() ||
                session.contents.isDestroyed() ||
                this.#documents.get(session.contents) !== session.document ||
                session.contents.getURL() !== page.url
            )
                throw new Error('Page changed during capture');
        };

        if ((await this.#run(session, annotationGuestScript('verify', sequence))) !== true)
            throw new Error('Selection changed before capture');
        const zoom = session.contents.getZoomFactor();
        await this.#run(session, annotationGuestScript('evidence', true));
        let image: Buffer;
        try {
            image = await captureAnnotationImage(
                session.contents,
                viewport,
                selected,
                checkDocument,
                Math.min(
                    8,
                    retarget && session.editingId
                        ? [...session.markers].indexOf(session.editingId) + 1 || session.markers.size + 1
                        : session.markers.size + 1
                ),
                session.accent,
                typeof selection.scrollX === 'number' &&
                    typeof selection.scrollY === 'number' &&
                    typeof selection.layoutEpoch === 'number'
                    ? {
                          version: 1,
                          page,
                          viewport,
                          target: selected,
                          scrollX: selection.scrollX,
                          scrollY: selection.scrollY,
                          layoutEpoch: selection.layoutEpoch,
                          zoom,
                      }
                    : undefined
            );
        } finally {
            await this.#run(session, annotationGuestScript('evidence', false));
        }
        if (session.contents.getZoomFactor() !== zoom) throw new Error('Page changed during capture');
        if ((await this.#run(session, annotationGuestScript('verify', sequence))) !== true)
            throw new Error('Selection changed during capture');
        checkDocument();
        // A retarget is bound by the renderer once it accepts it, so a refused change never replaces the anchor.
        const annotationId = retarget ? (session.editingId ?? session.pendingId) : (session.pendingId ??= randomUUID());
        if (!annotationId) throw new Error('No open comment to change');
        if (
            !retarget &&
            (await this.#run(session, annotationGuestScript('bind', { id: annotationId, sequence }))) !== true
        )
            throw new Error('Selection anchor is no longer available');
        checkDocument();
        session.captured.set(sequence, selected);
        if (session.captured.size > 32) session.captured.delete(session.captured.keys().next().value!);
        return {
            ...response,
            selection: {
                sequence,
                ...(validPosition(selection.pin as BrowserAnnotationPosition)
                    ? { pin: selection.pin as BrowserAnnotationPosition }
                    : {}),
                annotationId,
                target: selected,
                viewport,
                page,
                image: `data:image/png;base64,${image.toString('base64')}`,
                ...(retarget ? { retarget: true } : {}),
            },
        };
    }

    #matches(command: BrowserAnnotationCommand, session: Session): boolean {
        return command.tabId === session.tabId && command.owner === session.owner;
    }

    #check(session: Session): void {
        if (this.#session !== session || !session.valid() || session.contents.isDestroyed())
            throw new Error('Browser annotation session changed');
    }
}
