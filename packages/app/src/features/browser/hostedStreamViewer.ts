import type { HostedBrowserRequest, ProjectId } from '@clowdy/protocol';
import type { HostedBrowserStreamControl, HostedBrowserStreamFrame } from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserViewerStream } from '../../daemon/hostedBrowserStream';
import type { Transport } from '../../daemon/transport';

type Control = Exclude<HostedBrowserRequest, { action: 'frame' | 'close' }>;
export type HostedStreamAction = {
    [K in Control['action']]: Omit<Extract<Control, { action: K }>, 'sessionId'>;
}[Control['action']];
type Sessionless<T> = T extends unknown ? Omit<T, 'sessionId'> : never;
export type HostedPointerAction =
    | Sessionless<import('@clowdy/protocol/hostedBrowserStream').HostedBrowserPointer>
    | Sessionless<import('@clowdy/protocol/hostedBrowserStream').HostedBrowserWheel>;
export type HostedDisplayFrame = Omit<HostedBrowserStreamFrame, 'data'> & { src: string };
interface RetainedHostedSession {
    sessionId: string;
    url: string;
    expires: number;
    keyboard: boolean;
    pointer: boolean;
    inputWindow?: 4;
}
const sessions = new WeakMap<Transport, Map<string, RetainedHostedSession>>();
export function retainedHostedSession(transport: Transport, key: string): RetainedHostedSession | undefined {
    const entries = sessions.get(transport);
    const session = entries?.get(key);
    if (session && session.expires > Date.now()) return session;
    entries?.delete(key);
}
function forget(transport: Transport, key: string) {
    sessions.get(transport)?.delete(key);
}

/** Keeps only session identity while detached, never decoded page bytes or delayed input. */
export function createHostedStreamViewer(
    transport: Transport,
    projectId: ProjectId,
    key: string,
    show: (frame: HostedDisplayFrame) => void,
    fail: (error: unknown) => void,
    settled: () => void = () => {},
    keyboardSupport: (supported: boolean) => void = () => {},
    disarmInput: () => void = () => {},
    pointerSupport: (supported: boolean) => void = () => {},
    target?: import('@clowdy/protocol').HostedBrowserTarget,
    manualPlace?: import('../../daemon/transport').PlaceRef
) {
    const retained = target
        ? {
              ...target,
              expires: Number.POSITIVE_INFINITY,
              keyboard: target.keyboard === true,
              pointer: target.pointer === true,
          }
        : retainedHostedSession(transport, key);
    const sessionId = retained?.sessionId ?? crypto.randomUUID();
    const abort = new AbortController();
    let stream: HostedBrowserViewerStream | undefined;
    let pending: HostedDisplayFrame | undefined;
    let displayed: HostedDisplayFrame | undefined;
    let objectUrl: string | undefined;
    let url = retained?.url ?? '';
    let started = !!retained;
    let established = !!retained;
    let busy = false;
    let keyboardEnabled = retained?.keyboard === true;
    let keyboardDisarmed = false;
    let pointerEnabled = retained?.pointer === true;
    let gestureActive = false;
    let locallyPressed = false;
    let gestureRevision = 0;
    let outstanding = 0;
    let inputWindow = retained?.inputWindow === 4 ? 4 : 1;
    let inputEpoch = 0;
    let pipelineBlocked = false;
    let serialBusy = false;
    let releaseSent = false;
    pointerSupport(pointerEnabled);
    type Keyboard = HostedBrowserStreamControl;
    const keys: Array<{ action: Keyboard; revision: number }> = [];
    const dispatch = (action: HostedBrowserStreamControl, revision: number) => {
        if (!(inputWindow === 4 ? stream?.control(action, revision, inputEpoch) : stream?.control(action, revision)))
            return false;
        outstanding++;
        if (inputWindow === 4 && !['pointer', 'wheel', 'click', 'type', 'key'].includes(action.action))
            serialBusy = true;
        if (action.action === 'pointer' && action.phase === 'down') releaseSent = false;
        if (action.action === 'pointer' && action.phase === 'up') releaseSent = true;
        return true;
    };
    const cancelPointer = () => {
        if (!gestureActive && !(inputWindow === 4 && outstanding && !pipelineBlocked)) return;
        if (inputWindow === 4) pipelineBlocked = true;
        gestureActive = false;
        locallyPressed = false;
        releaseSent = false;
        clearKeys();
        if (stream && currentScope() && !abort.signal.aborted) {
            if (dispatch({ action: 'pointer', phase: 'cancel', sessionId }, gestureRevision)) busy = true;
        }
    };
    const clearKeys = () => {
        keys.length = 0;
    };
    const disarmKeyboard = () => {
        cancelPointer();
        clearKeys();
        keyboardDisarmed = true;
        if (queued?.action === 'click' || queued?.action === 'scroll') queued = undefined;
        disarmInput();
    };
    const disableKeyboard = () => {
        disarmKeyboard();
        keyboardEnabled = false;
        keyboardSupport(false);
    };
    keyboardSupport(keyboardEnabled);
    let autoSize: { width: number; height: number } | undefined;
    let resizing: { width: number; height: number } | undefined;
    const needsSize = () =>
        !!(
            autoSize &&
            displayed &&
            !displayed.controls.viewport &&
            (Math.abs(displayed.crop.width - autoSize.width) > 1 ||
                Math.abs(displayed.crop.height - autoSize.height) > 1)
        );
    let queued: HostedStreamAction | undefined;
    let queuedRevision: number | undefined;
    let closed = false;
    let failed = false;
    let attachment = 0;
    const currentScope = () => (transport.hostedBrowserGeneration ?? 0) === Number(key.split('|')[0]);
    const revoke = () => {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = undefined;
    };
    const error = (cause: unknown) => {
        if (abort.signal.aborted) return;
        disableKeyboard();
        pointerEnabled = false;
        pointerSupport(false);
        failed = true;
        attachment++;
        stream?.close();
        stream = undefined;
        queued = undefined;
        displayed = undefined;
        pending = undefined;
        revoke();
        forget(transport, key);
        fail(cause);
    };
    const drain = () => {
        if (!displayed || !stream || abort.signal.aborted || !currentScope()) return;
        if (
            busy &&
            (inputWindow === 1 ||
                outstanding >= inputWindow ||
                serialBusy ||
                pipelineBlocked ||
                !keys.length ||
                needsSize())
        )
            return;
        if (needsSize() && (!queued || queued.action !== 'viewport')) {
            if (resizing?.width === autoSize!.width && resizing?.height === autoSize!.height) return;
            resizing = autoSize;
            busy = true;
            if (!dispatch({ action: 'viewport', sessionId, viewport: null, autoSize }, displayed.revision))
                error(new Error('Browser resize unavailable'));
            return;
        }
        if (keys.length && !needsSize()) {
            const next = keys.shift()!;
            if (next.revision !== displayed.revision) {
                clearKeys();
                return;
            }
            busy = true;
            if (!dispatch(next.action, next.revision)) error(new Error('Browser input unavailable'));
            else if (inputWindow === 4) drain();
            return;
        }
        if (!queued) return;
        const action = queued;
        queued = undefined;
        if ((action.action === 'click' || action.action === 'scroll') && queuedRevision !== displayed.revision) return;
        busy = true;
        const sized =
            action.action === 'viewport' && action.viewport === null && autoSize ? { ...action, autoSize } : action;
        if (sized.action === 'viewport') resizing = sized.viewport === null ? autoSize : undefined;
        if (!dispatch({ ...sized, sessionId }, displayed.revision)) error(new Error('Browser input unavailable'));
    };
    const attach = () => {
        const generation = ++attachment;
        stream = transport.openHostedBrowserStream!(projectId, sessionId, {
            onFrame(frame) {
                if (abort.signal.aborted || failed || generation !== attachment || !currentScope()) return;
                if (displayed && displayed.revision !== frame.revision) {
                    cancelPointer();
                    clearKeys();
                    if (pointerEnabled) disarmInput();
                }
                revoke();
                if (displayed?.revision !== frame.revision) displayed = undefined;
                objectUrl = URL.createObjectURL(new Blob([new Uint8Array(frame.data)], { type: 'image/jpeg' }));
                pending = { ...frame, src: objectUrl };
                url = frame.url;
                show(pending);
            },
            onControlResult(message) {
                if (abort.signal.aborted || failed || generation !== attachment || !currentScope()) return;
                if (message.inputEpoch !== undefined) inputEpoch = Math.max(inputEpoch, message.inputEpoch);
                if (message.status !== 'ok') {
                    if (inputWindow === 4) pipelineBlocked = true;
                    disarmKeyboard();
                }
                settled();
                outstanding = Math.max(0, outstanding - 1);
                busy = outstanding > 0;
                if (!busy) {
                    serialBusy = false;
                    pipelineBlocked = false;
                }
                if (
                    !busy &&
                    releaseSent &&
                    !locallyPressed &&
                    !keys.some(item => item.action.action === 'pointer' && item.action.phase === 'down')
                ) {
                    gestureActive = false;
                    releaseSent = false;
                }
                drain();
            },
            onError(cause) {
                if (generation === attachment) error(cause);
            },
        });
    };
    if (retained) attach();
    return {
        pointer(action: HostedPointerAction): boolean {
            if (!pointerEnabled || failed || abort.signal.aborted || !currentScope()) return false;
            if (action.action === 'pointer' && action.phase === 'cancel') {
                cancelPointer();
                return true;
            }
            if (!displayed || needsSize() || pipelineBlocked || serialBusy || queued) return false;
            if (action.action === 'pointer' && action.phase === 'down') {
                if (locallyPressed) {
                    cancelPointer();
                    return false;
                }
                locallyPressed = true;
                keyboardDisarmed = false;
                gestureActive = true;
                gestureRevision = displayed.revision;
            }
            if (action.action === 'pointer' && action.phase === 'up') locallyPressed = false;
            const full = { ...action, sessionId } as HostedBrowserStreamControl;
            const last = keys.at(-1);
            if (
                action.action === 'pointer' &&
                action.phase === 'move' &&
                last?.action.action === 'pointer' &&
                last.action.phase === 'move'
            ) {
                last.action = full;
            } else if (
                action.action === 'wheel' &&
                last?.action.action === 'wheel' &&
                last.action.modifiers === action.modifiers
            ) {
                last.action = {
                    ...action,
                    sessionId,
                    deltaX: Math.max(-1000, Math.min(1000, last.action.deltaX + action.deltaX)),
                    deltaY: Math.max(-1000, Math.min(1000, last.action.deltaY + action.deltaY)),
                };
            } else {
                if (keys.length >= 32) {
                    disarmKeyboard();
                    return false;
                }
                keys.push({ action: full, revision: displayed.revision });
            }
            drain();
            return true;
        },
        keyboard(action: { action: 'type'; text: string } | { action: 'key'; key: string }): boolean {
            if (
                !keyboardEnabled ||
                keyboardDisarmed ||
                pipelineBlocked ||
                serialBusy ||
                !displayed ||
                needsSize() ||
                failed ||
                abort.signal.aborted ||
                !currentScope()
            )
                return false;
            const pending: Keyboard[] = [];
            if (action.action === 'type') {
                let text = '';
                for (const char of action.text) {
                    if (text.length + char.length > 1024) {
                        pending.push({ action: 'type', sessionId, text });
                        text = '';
                    }
                    text += char;
                }
                if (text) pending.push({ action: 'type', sessionId, text });
            } else pending.push({ ...action, sessionId });
            if (
                keys.length + pending.length > 32 ||
                [...keys.map(item => item.action), ...pending].reduce(
                    (size, item) =>
                        size +
                        (item.action === 'type' ? item.text.length : item.action === 'key' ? item.key.length : 0),
                    0
                ) > 8192
            ) {
                disarmKeyboard();
                return false;
            }
            keys.push(...pending.map(action => ({ action, revision: displayed!.revision })));
            drain();
            return true;
        },
        resize(size: { width: number; height: number }) {
            if (abort.signal.aborted || !currentScope()) return;
            if (autoSize?.width === size.width && autoSize?.height === size.height) return;
            cancelPointer();
            clearKeys();
            autoSize = size;
            if (queued?.action === 'click' || queued?.action === 'scroll') queued = undefined;
            drain();
        },
        send(action: HostedStreamAction | { action: 'frame' }) {
            if (abort.signal.aborted || action.action === 'frame') return;
            if (!currentScope()) {
                error(new Error('Browser connection changed'));
                return;
            }
            if (
                (action.action === 'click' || action.action === 'scroll') &&
                (!displayed || needsSize() || pipelineBlocked || serialBusy)
            )
                return;
            if (action.action !== 'click' && action.action !== 'scroll') {
                cancelPointer();
                clearKeys();
            }
            if (
                queued &&
                queued.action !== 'click' &&
                queued.action !== 'scroll' &&
                (action.action === 'click' || action.action === 'scroll')
            )
                return;
            if (action.action === 'click' && displayed) {
                if (keys.length >= 32) {
                    if (keyboardEnabled) disarmKeyboard();
                    return;
                }
                keyboardDisarmed = false;
                keys.push({ action: { ...action, sessionId }, revision: displayed.revision });
                drain();
                return;
            }
            queuedRevision = displayed?.revision;
            if (!started || failed) {
                if (action.action !== 'open') return;
                failed = false;
                started = true;
                url = action.url;
                busy = true;
                const open = async () => {
                    if (!manualPlace || !transport.openHostedBrowserTarget || !transport.selectHostedBrowserTarget)
                        throw new Error('Scoped hosted browsing is unavailable');
                    const opened = await transport.openHostedBrowserTarget(
                        projectId,
                        { sessionId, url: action.url, place: manualPlace },
                        abort.signal
                    );
                    if (abort.signal.aborted || !currentScope()) throw new Error('Browser connection changed');
                    if (opened.sessionId !== sessionId) throw new Error('Browser target changed');
                    await transport.selectHostedBrowserTarget(
                        projectId,
                        { sessionId, tabId: opened.tabId, place: manualPlace },
                        abort.signal
                    );
                    return opened;
                };
                const opening = transport.capabilities?.hostedBrowserTargets
                    ? open()
                    : transport.hostedBrowser!(projectId, { ...action, sessionId }, abort.signal);
                void opening.then(reply => {
                    if (abort.signal.aborted || !currentScope()) return;
                    busy = false;
                    inputWindow = reply.inputWindow === 4 ? 4 : 1;
                    inputEpoch = 0;
                    outstanding = 0;
                    resizing = undefined;
                    pipelineBlocked = false;
                    serialBusy = false;
                    keyboardEnabled = reply.keyboard === true;
                    pointerEnabled = reply.pointer === true;
                    pointerSupport(pointerEnabled);
                    keyboardDisarmed = false;
                    keyboardSupport(keyboardEnabled);
                    established = true;
                    attach();
                }, error);
                return;
            }
            if (queued?.action === 'scroll' && action.action === 'scroll') {
                queued = { ...action, deltaY: Math.max(-1000, Math.min(1000, queued.deltaY + action.deltaY)) };
            } else queued = action;
            drain();
        },
        rendered(src: string) {
            if (abort.signal.aborted || pending?.src !== src || !stream || !currentScope()) return;
            displayed = pending;
            pending = undefined;
            if (!needsSize()) resizing = undefined;
            if (!stream.acknowledge(displayed.sequence)) {
                error(new Error('Browser acknowledgement failed'));
                return;
            }
            drain();
        },
        failed: error,
        detach() {
            cancelPointer();
            abort.abort();
            stream?.close();
            revoke();
            clearKeys();
            queued = undefined;
            if (
                closed ||
                !established ||
                !url ||
                failed ||
                (transport.hostedBrowserGeneration ?? 0) !== Number(key.split('|')[0])
            )
                return;
            if (target) return;
            const entries = sessions.get(transport) ?? new Map<string, RetainedHostedSession>();
            sessions.set(transport, entries);
            if (entries.size >= 8) entries.delete(entries.keys().next().value!);
            entries.set(key, {
                sessionId,
                url,
                keyboard: keyboardEnabled,
                pointer: pointerEnabled,
                ...(inputWindow === 4 ? { inputWindow: 4 as const } : {}),
                expires: Date.now() + 60_000,
            });
        },
        close() {
            disableKeyboard();
            closed = true;
            abort.abort();
            stream?.close();
            revoke();
            queued = undefined;
            forget(transport, key);
            if (started && currentScope())
                void transport.hostedBrowser!(projectId, { action: 'close', sessionId }).catch(() => undefined);
        },
    };
}
