import type { NativeScrollRecord } from '../../shared/bridge';

/**
 * The list that holds the messages (`[data-swipe-root]`), or their parent when a message is drawn on its own.
 * That element has the one wheel listener. Every message shares one native-scroll subscription, and a record goes
 * only to the message that owns the gesture.
 */
const SWIPE_ROOT = '[data-swipe-root]';

type Session = {
    element: HTMLElement;
    root: HTMLElement;
    receive: (record: NativeScrollRecord) => void;
    onWheel?: (event: WheelEvent) => void;
    onOutside?: (event: WheelEvent) => void;
};

type RootSlot = {
    root: HTMLElement;
    sessions: Set<Session>;
    listener: (event: WheelEvent) => void;
};

// Only one DOM target can own a physical gesture, even if the pointer moves to another target.
let active: Session | undefined;
let depth = 0;
let stopIpc: (() => void) | undefined;
const byElement = new Map<HTMLElement, Session>();
const roots = new Map<HTMLElement, RootSlot>();

function sessionAt(node: Node, slot: RootSlot): Session | undefined {
    let element: Element | null = node instanceof Element ? node : node.parentElement;

    while (element) {
        if (element instanceof HTMLElement) {
            const session = byElement.get(element);

            if (session && slot.sessions.has(session)) return session;
        }

        if (element === slot.root) break;
        element = element.parentElement;
    }

    return undefined;
}

function onRootWheel(slot: RootSlot, event: WheelEvent) {
    const node = event.target instanceof Node ? event.target : null;

    if (!node) return;

    if (active && slot.sessions.has(active)) {
        if (!active.element.contains(node)) active.onOutside?.(event);
        else active.onWheel?.(event);
        return;
    }

    // A gesture owned by another list is not this list's to start.
    if (active) return;

    sessionAt(node, slot)?.onWheel?.(event);
}

/** Wheels that leave the list (a dialog, a menu) still belong to the gesture that is open. */
function onDocumentWheel(event: WheelEvent) {
    if (!active) return;

    const node = event.target;

    if (!(node instanceof Node) || active.root.contains(node)) return;

    active.onOutside?.(event);
}

function attach(session: Session) {
    let slot = roots.get(session.root);

    if (!slot) {
        const created: RootSlot = { root: session.root, sessions: new Set(), listener: () => undefined };

        created.listener = event => onRootWheel(created, event);
        session.root.addEventListener('wheel', created.listener, { capture: true, passive: false });
        roots.set(session.root, created);
        slot = created;
    }

    slot.sessions.add(session);
    byElement.set(session.element, session);
}

function detach(session: Session) {
    byElement.delete(session.element);

    const slot = roots.get(session.root);

    if (!slot) return;

    slot.sessions.delete(session);

    if (slot.sessions.size > 0) return;

    session.root.removeEventListener('wheel', slot.listener, { capture: true });
    roots.delete(session.root);
}

function retainIpc() {
    depth += 1;

    if (depth !== 1) return;

    const bridge = window.desktop?.nativeScroll;

    if (!bridge?.available || !bridge.snapshot) return;

    stopIpc = bridge.subscribe(record => active?.receive(record));
}

function releaseIpc() {
    depth -= 1;

    if (depth > 0) return;

    depth = 0;
    stopIpc?.();
    stopIpc = undefined;
}

function claim(session: Session) {
    active = session;
    document.addEventListener('wheel', onDocumentWheel, { capture: true, passive: false });
}

function release(session: Session) {
    if (active !== session) return;

    active = undefined;
    document.removeEventListener('wheel', onDocumentWheel, { capture: true });
}

/** DOM wheels still choose the target and perform movement. Native records only supply lifecycle. */
export function nativeWheel(target: HTMLElement, end: (release: boolean) => void) {
    const bridge = window.desktop?.nativeScroll;
    const root = target.closest<HTMLElement>(SWIPE_ROOT) ?? target.parentElement ?? document.documentElement;
    let gesture = 0;
    let barrier = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const session: Session = {
        element: target,
        root,
        receive: record => {
            if (!gesture || record.sequence <= barrier) return;

            barrier = record.sequence;

            if (record.kind === 'cancel' || record.phase & 16) finish(false);
            else if (record.phase & 8) {
                // The last wheel of this swipe is often still queued when the fingers-up event arrives. Wait for it,
                // apply it to the pull, and only then commit. Momentum is not part of that pull.
                clearTimeout(pending);
                pending = setTimeout(
                    () =>
                        finish(
                            !document.querySelector(
                                '[role="dialog"], [role="alertdialog"], [role="menu"], [data-modal-overlay], [data-modal-clickout-layer]'
                            )
                        ),
                    40
                );
            }
        },
    };
    const reset = () => {
        clearTimeout(pending);
        pending = undefined;
        gesture = 0;
        release(session);
    };
    const finish = (releaseGesture: boolean) => {
        if (!gesture) return;
        reset();
        end(releaseGesture);
    };

    attach(session);
    retainIpc();

    return {
        onOutsideWheel(listener: (event: WheelEvent) => void) {
            session.onOutside = listener;
        },
        /** The list calls this for a wheel that belongs to the message. There is no listener on the message itself. */
        onWheel(listener: (event: WheelEvent) => void) {
            session.onWheel = listener;
        },
        wheel(event: WheelEvent): 'phased' | 'fallback' | 'momentum' | 'ignore' {
            if (!bridge?.available || !bridge.snapshot) return 'fallback';
            const snapshot = bridge.snapshot();
            if (!snapshot) return 'fallback';
            const last = snapshot.last;
            if (gesture) {
                const tail = !snapshot.active && snapshot.gesture === gesture && last?.kind === 'scroll' ? last : null;
                // Inertia after the fingers lift must not keep pulling, and must not cancel a pull that already landed.
                if (tail && tail.momentumPhase !== 0) return 'momentum';
                // A wheel queued behind the fingers-up event is still this swipe. The release timer commits whatever it leaves.
                if (tail) {
                    barrier = Math.max(barrier, snapshot.sequence);
                    return 'phased';
                }
                if (!snapshot.active || snapshot.gesture !== gesture) {
                    finish(false);
                    return 'ignore';
                }
                barrier = Math.max(barrier, snapshot.sequence);
                return 'phased';
            }
            if (active && active !== session) return 'ignore';
            if (snapshot.active && last?.kind === 'scroll' && last.precise) {
                // Do not adopt a gesture that began over another DOM target.
                if (snapshot.origin && document.elementFromPoint) {
                    const origin = document.elementFromPoint(snapshot.origin.x, snapshot.origin.y);
                    if (!origin || !target.contains(origin)) return 'ignore';
                }
                // The latest native event may already belong to another queued gesture.
                if (Math.abs(last.x - event.clientX) > 12 || Math.abs(last.y - event.clientY) > 12) return 'ignore';
                claim(session);
                gesture = snapshot.gesture;
                barrier = snapshot.sequence;
                return 'phased';
            }
            if (last?.kind === 'cancel' || (last?.kind === 'scroll' && (last.phase !== 0 || last.momentumPhase !== 0)))
                return 'ignore';
            return 'fallback';
        },
        cancel() {
            finish(false);
        },
        dispose() {
            reset();
            detach(session);
            releaseIpc();
        },
    };
}
