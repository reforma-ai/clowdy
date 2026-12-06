import type { BrowserAnnotation } from '@clowdy/protocol';

type Target = BrowserAnnotation['target'];
type Rect = Extract<Target, { kind: 'element' }>['rect'];
type Viewport = BrowserAnnotation['viewport'];
export type AnnotationGuestMarker = { id: string; target: Target; sequence?: number };
export type AnnotationGuestSelection = { sequence: number; target: Target; viewport: Viewport };
export type AnnotationGuestBind = { id: string; sequence: number };
export type AnnotationGuestPointer = {
    phase: 'down' | 'move' | 'up';
    x: number;
    y: number;
    shift: boolean;
    button: number;
};
export type AnnotationGuestPoll = {
    selection?: AnnotationGuestSelection;
    markerId?: string;
    reason?: 'sensitive-surface';
};

type RegionSample = { element: Element; rect: Rect; x: number; y: number };
type Anchor = (
    | { kind: 'element'; element: Element }
    | {
          kind: 'text';
          range: Range;
          text: string;
          nodes: Node[];
          start: Node;
          end: Node;
          startOffset: number;
          endOffset: number;
      }
    | {
          kind: 'regions';
          rects: Rect[];
          viewport: Viewport;
          scrollX: number;
          scrollY: number;
          regionEpoch: number;
          samples: RegionSample[];
      }
) & { invalid?: boolean };

type Controller = {
    start(): void;
    stop(): void;
    poll(): AnnotationGuestPoll;
    markers(markers: AnnotationGuestMarker[]): void;
    verify(sequence: number): boolean;
    pointer(input: AnnotationGuestPointer): void;
    space(held: boolean): void;
    bind(input: AnnotationGuestBind): boolean;
    dismiss(): void;
};

// This complete function is serialized into the isolated world; no app API is made available to the guest.
function guestController(): Controller {
    let running = false;
    let suspended = false;
    let regionEpoch = 0;
    let sequence = 0;
    let root: HTMLElement | undefined;
    let overlay: ShadowRoot | undefined;
    let style: HTMLStyleElement | undefined;
    let pending: AnnotationGuestPoll = {};
    let current: { selection: AnnotationGuestSelection; anchor: Anchor; scrollX: number; scrollY: number } | undefined;
    const selections = new Map<number, Anchor>();
    const markerAnchors = new Map<string, Anchor>();
    let visible: AnnotationGuestMarker[] = [];
    let hover: Element | undefined;
    let gesture:
        | { x: number; y: number; element: Element; text?: { node: Node; offset: number }; append: boolean }
        | undefined;
    let preview: Rect[] = [];
    let observer: MutationObserver | undefined;
    let cursorStyle = '';
    let cursorSheet: CSSStyleSheet | undefined;
    let currentCursor = '';
    let nativeOwned: { anchor: Node; focus: Node; anchorOffset: number; focusOffset: number } | undefined;
    let markerPressed: string | undefined;
    let markerHits: { id: string; x: number; y: number }[] = [];
    const excluded =
        'input, textarea, select, option, iframe, frame, object, embed, [contenteditable]:not([contenteditable="false"])';
    const snapshot = () => ({ width: innerWidth, height: innerHeight });
    const rect = (r: DOMRect): Rect => ({ x: r.x, y: r.y, width: r.width, height: r.height });
    const positive = (r: Rect) => r.width > 0 && r.height > 0 && Object.values(r).every(Number.isFinite);
    const safe = (element: Element | null): element is Element =>
        !!element && element !== root && element !== document.documentElement && !element.closest(excluded);
    const elementAt = (x: number, y: number) => {
        const element = document.elementFromPoint(x, y);
        return safe(element) ? element : undefined;
    };
    const hasSensitiveSurface = () =>
        Array.from(document.querySelectorAll('input[type=password], iframe, frame, object, embed')).some(input => {
            const r = input.getBoundingClientRect();
            return (
                r.width > 0 &&
                r.height > 0 &&
                r.right > 0 &&
                r.bottom > 0 &&
                r.top < innerHeight &&
                r.left < innerWidth &&
                getComputedStyle(input).visibility !== 'hidden'
            );
        });
    const documentRect = (r: Rect): Rect => ({ ...r, x: r.x + scrollX, y: r.y + scrollY });
    const viewportRect = (r: Rect): Rect => ({ ...r, x: r.x - scrollX, y: r.y - scrollY });
    function hitAt(x: number, y: number): Element | undefined {
        return document.elementsFromPoint?.(x, y).find(item => safe(item)) ?? elementAt(x, y);
    }
    function regionSamples(rects: Rect[]): RegionSample[] {
        const found: RegionSample[] = [];
        for (const area of rects) {
            const points = [
                [area.x + area.width / 2, area.y + area.height / 2],
                [area.x + 1, area.y + 1],
                [area.x + area.width - 1, area.y + area.height - 1],
            ];
            for (const [x, y] of points) {
                if (x === undefined || y === undefined || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight)
                    continue;
                const element = hitAt(x, y);
                if (!element) return [];
                found.push({ element, rect: rect(element.getBoundingClientRect()), x, y });
            }
        }
        return found;
    }
    function anchorRects(anchor: Anchor): Rect[] {
        if (anchor.invalid) return [];
        if (anchor.kind === 'element')
            return anchor.element.isConnected && safe(anchor.element)
                ? [rect(anchor.element.getBoundingClientRect())].filter(positive)
                : [];
        if (anchor.kind === 'text') {
            const range = anchor.range;
            return range.startContainer === anchor.start &&
                range.endContainer === anchor.end &&
                range.startOffset === anchor.startOffset &&
                range.endOffset === anchor.endOffset &&
                range.startContainer.isConnected &&
                range.endContainer.isConnected &&
                range.toString() === anchor.text &&
                safe(range.startContainer.parentElement) &&
                safe(range.endContainer.parentElement)
                ? Array.from(range.getClientRects(), rect).filter(positive).slice(0, 32)
                : [];
        }
        // An arbitrary region need not be attached to a single DOM node. Refuse relocation
        // when viewport, scroll, or sampled live element geometry differs rather than assuming that fixed/scrolling layers
        // stayed underneath those coordinates.
        if (
            anchor.regionEpoch !== regionEpoch ||
            anchor.viewport.width !== innerWidth ||
            anchor.viewport.height !== innerHeight ||
            anchor.scrollX !== scrollX ||
            anchor.scrollY !== scrollY ||
            anchor.samples.some(
                sample =>
                    !sample.element.isConnected ||
                    hitAt(sample.x, sample.y) !== sample.element ||
                    JSON.stringify(rect(sample.element.getBoundingClientRect())) !== JSON.stringify(sample.rect)
            )
        )
            return [];
        return anchor.rects.map(viewportRect);
    }
    const intersect = (r: Rect) => r.x + r.width > 0 && r.y + r.height > 0 && r.x < innerWidth && r.y < innerHeight;
    function box(r: Rect, extra = '') {
        const div = document.createElement('div');
        div.className = 'outline ' + extra;
        div.style.cssText = 'left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
        overlay?.append(div);
    }
    function paint() {
        if (!overlay || !root) return;
        root.style.display = suspended ? 'none' : 'block';
        for (const node of Array.from(overlay.children)) if (node !== style) node.remove();
        markerHits = [];
        if (suspended) return;
        // A top-frame listener cannot intercept events dispatched inside nested documents.
        // Block their visible areas while annotating; they remain usable under Space suspension.
        for (const frame of Array.from(document.querySelectorAll('iframe, frame, object, embed'))) {
            const r = rect(frame.getBoundingClientRect());
            if (!positive(r) || !intersect(r)) continue;
            const shield = document.createElement('div');
            shield.style.cssText =
                'position:absolute;pointer-events:auto;left:' +
                r.x +
                'px;top:' +
                r.y +
                'px;width:' +
                r.width +
                'px;height:' +
                r.height +
                'px';
            for (const event of [
                'pointerdown',
                'pointerup',
                'mousedown',
                'mouseup',
                'click',
                'dblclick',
                'auxclick',
                'contextmenu',
            ])
                shield.addEventListener(event, suppress);
            overlay.append(shield);
        }
        for (const marker of visible) {
            const anchor = markerAnchors.get(marker.id);
            const rs = anchor ? anchorRects(anchor).filter(intersect) : [];
            if (!rs.length) continue;
            rs.forEach(r => box(r, 'saved'));
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = String(visible.indexOf(marker) + 1);
            button.setAttribute('aria-label', 'Edit browser comment ' + button.textContent);
            button.style.cssText =
                'left:' +
                Math.max(0, Math.min(innerWidth - 24, rs[0]!.x)) +
                'px;top:' +
                Math.max(0, Math.min(innerHeight - 24, rs[0]!.y)) +
                'px';
            markerHits.push({
                id: marker.id,
                x: Math.max(0, Math.min(innerWidth - 24, rs[0]!.x)),
                y: Math.max(0, Math.min(innerHeight - 24, rs[0]!.y)),
            });
            button.addEventListener('click', e => {
                if (!running || suspended || !e.isTrusted) return;
                e.preventDefault();
                e.stopImmediatePropagation();
                pending.markerId = marker.id;
            });
            overlay.append(button);
        }
        const nativeText = hasOwnedSelection();
        if (current && !(current.anchor.kind === 'text' && nativeText))
            anchorRects(current.anchor).forEach(r => box(r, 'selected'));
        if (preview.length) preview.forEach(r => box(r, 'selected'));
        else if (!nativeText && hover && hover.isConnected && !gesture) box(rect(hover.getBoundingClientRect()));
    }
    const suppress = (event: Event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    const ownTarget = (event: Event) => event.target === root;
    function position(x: number, y: number) {
        const caret = document.caretPositionFromPoint?.(x, y);
        if (!caret || caret.offsetNode.nodeType !== Node.TEXT_NODE || !safe(caret.offsetNode.parentElement))
            return undefined;
        const parent = caret.offsetNode.parentElement!;
        if (getComputedStyle(parent).userSelect === 'none') return undefined;
        // caretPositionFromPoint can snap outside the actual line: only treat hits within a text rectangle as text.
        const range = document.createRange();
        range.selectNodeContents(caret.offsetNode);
        if (!Array.from(range.getClientRects()).some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom))
            return undefined;
        return { node: caret.offsetNode, offset: caret.offset };
    }
    function hasOwnedSelection() {
        const native = getSelection();
        const owned = nativeOwned;
        return Boolean(
            owned &&
                native &&
                !native.isCollapsed &&
                native.anchorNode === owned.anchor &&
                native.focusNode === owned.focus &&
                native.anchorOffset === owned.anchorOffset &&
                native.focusOffset === owned.focusOffset
        );
    }
    function clearOwnedSelection() {
        if (hasOwnedSelection()) getSelection()?.removeAllRanges();
        nativeOwned = undefined;
    }
    function drawRange(start: { node: Node; offset: number }, end: { node: Node; offset: number }) {
        try {
            const native = getSelection();
            if (!native) return undefined;
            native.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
            nativeOwned = { anchor: start.node, focus: end.node, anchorOffset: start.offset, focusOffset: end.offset };
            if (native.isCollapsed || !native.rangeCount) return undefined;
            return native.getRangeAt(0).cloneRange();
        } catch {
            return undefined;
        }
    }
    const region = (start: { x: number; y: number }, e: PointerEvent): Rect => ({
        x: Math.min(start.x, e.clientX),
        y: Math.min(start.y, e.clientY),
        width: Math.abs(e.clientX - start.x),
        height: Math.abs(e.clientY - start.y),
    });
    function setCursor(cursor: 'comment' | 'text' | null) {
        if (currentCursor === (cursor ?? '')) return;
        currentCursor = cursor ?? '';
        // Match Reforma's white comment glyph (rounded droplet with a bottom-left hotspot).
        const svg =
            '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20"><path d="M10 1a9 9 0 0 1 0 18H3.5A2.5 2.5 0 0 1 1 16.5V10a9 9 0 0 1 9-9Z" fill="white" stroke="#3d3b39" stroke-width="1.25"/></svg>';
        const value =
            cursor === 'comment' ? `url("data:image/svg+xml,${encodeURIComponent(svg)}") 1 19, default` : cursor;
        // A site can specify cursor on its own elements. Apply a temporary sheet rather
        // than changing each page element; remove only this sheet on Space or mode exit.
        try {
            if (cursor) {
                cursorSheet ??= new CSSStyleSheet();
                cursorSheet.replaceSync(`* { cursor: ${value} !important; }`);
                if (!document.adoptedStyleSheets.includes(cursorSheet))
                    document.adoptedStyleSheets = [...document.adoptedStyleSheets, cursorSheet];
            } else if (cursorSheet) {
                document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== cursorSheet);
            }
        } catch {
            document.documentElement.style.cursor = value ?? cursorStyle;
        }
    }
    function begin(e: PointerEvent) {
        if (!e.isTrusted || suspended || ownTarget(e)) return;
        suppress(e);
        if (e.button !== 0) return;
        const element = elementAt(e.clientX, e.clientY);
        if (!element) return;
        gesture = {
            x: e.clientX,
            y: e.clientY,
            element,
            text: e.shiftKey ? undefined : position(e.clientX, e.clientY),
            append: e.shiftKey,
        };
        if (!e.shiftKey) current = undefined;
        preview = [];
        clearOwnedSelection();
    }
    function move(e: PointerEvent) {
        if (!e.isTrusted || suspended || ownTarget(e)) return;
        if (!gesture) {
            hover = elementAt(e.clientX, e.clientY);
            setCursor(position(e.clientX, e.clientY) && !e.shiftKey ? 'text' : 'comment');
        } else {
            // Do not hand a synthetic drag to the site. Hover remains native when not dragging.
            suppress(e);
            const start = gesture;
            const end = start.text && position(e.clientX, e.clientY);
            if (start.text && end) {
                drawRange(start.text, end);
                preview = [];
            } else {
                preview = [region(start, e)].filter(positive);
            }
        }
        paint();
    }
    function finish(e: PointerEvent) {
        if (!e.isTrusted || suspended || ownTarget(e)) return;
        suppress(e);
        const start = gesture;
        gesture = undefined;
        preview = [];
        if (hasSensitiveSurface()) {
            pending.reason = 'sensitive-surface';
            paint();
            return;
        }
        if (!start || e.button !== 0) {
            paint();
            return;
        }
        const dragged = Math.hypot(e.clientX - start.x, e.clientY - start.y) >= 4;
        let anchor: Anchor;
        let target: Target;
        const end = start.text && position(e.clientX, e.clientY);
        if (dragged && start.text && end) {
            const range = drawRange(start.text, end);
            const text = range?.toString();
            if (!range || !text || text.length > 4000) {
                paint();
                return;
            }
            const nodes: Node[] = [range.startContainer, range.endContainer];
            const walk = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_ALL);
            let node: Node | null;
            let inspected = 0;
            while ((node = walk.nextNode())) {
                if (++inspected > 4096) {
                    clearOwnedSelection();
                    paint();
                    return;
                }
                if (range.intersectsNode(node) && !nodes.includes(node)) nodes.push(node);
            }
            anchor = {
                kind: 'text',
                range,
                text,
                nodes,
                start: range.startContainer,
                end: range.endContainer,
                startOffset: range.startOffset,
                endOffset: range.endOffset,
            };
            const rects = anchorRects(anchor);
            if (!rects.length) {
                paint();
                return;
            }
            target = { kind: 'text', rects, text };
        } else if (dragged) {
            const r = region(start, e);
            const previous =
                start.append && current?.anchor.kind === 'regions' && anchorRects(current.anchor).length > 0
                    ? current.anchor.rects
                    : [];
            if (!positive(r) || previous.length >= 32) {
                paint();
                return;
            }
            const rects = [...previous, documentRect(r)];
            anchor = {
                kind: 'regions',
                rects,
                samples: regionSamples(rects.map(viewportRect)),
                viewport: snapshot(),
                regionEpoch,
                scrollX,
                scrollY,
            };
            const anchoredRects = anchorRects(anchor);
            if (!anchor.samples.length || !anchoredRects.length) {
                paint();
                return;
            }
            target = { kind: 'regions', rects: anchoredRects };
        } else {
            anchor = { kind: 'element', element: start.element };
            const r = anchorRects(anchor)[0];
            if (!r || !intersect(r)) {
                paint();
                return;
            }
            target = { kind: 'element', rect: r };
        }
        const selection = { sequence: ++sequence, viewport: snapshot(), target };
        selections.set(sequence, anchor);
        if (selections.size > 64) selections.delete(selections.keys().next().value!);
        current = { selection, anchor, scrollX, scrollY };
        pending.selection = selection;
        paint();
    }
    function stopActivating(e: Event) {
        if (running && !suspended && e.isTrusted && !ownTarget(e)) suppress(e);
    }
    function space(held: boolean) {
        if (held) clearOwnedSelection();
        suspended = held;
        gesture = undefined;
        markerPressed = undefined;
        preview = [];
        hover = undefined;
        setCursor(suspended ? null : 'comment');
        paint();
    }
    function pointer(input: AnnotationGuestPointer) {
        if (observer) checkMutations(observer.takeRecords());
        if (!running || suspended || !root?.isConnected || !Number.isFinite(input.x) || !Number.isFinite(input.y))
            return;
        const hit = () =>
            markerHits.find(
                marker =>
                    input.x >= marker.x && input.x <= marker.x + 24 && input.y >= marker.y && input.y <= marker.y + 24
            )?.id;
        if (input.phase === 'down') {
            markerPressed = hit();
            if (markerPressed) return;
        }
        if (input.phase === 'up' && markerPressed) {
            if (markerPressed === hit()) pending.markerId = markerPressed;
            markerPressed = undefined;
            return;
        }
        // This object is internal to the isolated-world controller, never dispatched as a DOM event.
        // The caller is main's native mouse-event handler; website-created PointerEvents do not reach it.
        const event = {
            isTrusted: true,
            button: input.button,
            clientX: input.x,
            clientY: input.y,
            shiftKey: input.shift,
            target: null,
            preventDefault() {},
            stopImmediatePropagation() {},
        } as unknown as PointerEvent;
        if (input.phase === 'down') begin(event);
        else if (input.phase === 'move') move(event);
        else if (input.phase === 'up') finish(event);
    }
    function reset() {
        clearOwnedSelection();
        suspended = false;
        markerPressed = undefined;
        gesture = undefined;
        preview = [];
        hover = undefined;
        setCursor('comment');
        paint();
    }
    function layoutChanged(e: Event) {
        if (e.type === 'scroll' && e.target !== document && e.target !== window) regionEpoch++;
        paint();
    }
    function touchesElement(record: MutationRecord, element: Element): boolean {
        // Invalidate even a remove/reinsert of the same object; it may now name a different target.
        if (
            record.type === 'childList' &&
            [...record.removedNodes].some(node => node === element || node.contains(element))
        )
            return true;
        return record.target === element || element.contains(record.target);
    }
    function touchesAnchor(record: MutationRecord, anchor: Anchor): boolean {
        if (anchor.kind === 'element') return touchesElement(record, anchor.element);
        if (anchor.kind === 'regions') return anchor.samples.some(sample => touchesElement(record, sample.element));
        return anchor.nodes.some(
            node =>
                record.target === node ||
                (record.type === 'childList' &&
                    [...record.removedNodes].some(removed => removed === node || removed.contains(node)))
        );
    }
    function changed(records: MutationRecord[]) {
        const affected = (anchor: Anchor) => records.some(record => touchesAnchor(record, anchor));
        if (current && affected(current.anchor)) {
            current.anchor.invalid = true;
            if (pending.selection?.sequence === current.selection.sequence) delete pending.selection;
            current = undefined;
            clearOwnedSelection();
        }
        for (const [id, anchor] of selections)
            if (affected(anchor)) {
                anchor.invalid = true;
                selections.delete(id);
            }
        for (const [id, anchor] of markerAnchors)
            if (affected(anchor)) {
                anchor.invalid = true;
                markerAnchors.delete(id);
                if (pending.markerId === id) delete pending.markerId;
            }
        if (gesture && records.some(record => touchesElement(record, gesture!.element))) {
            gesture = undefined;
            preview = [];
            clearOwnedSelection();
        }
        markerPressed = undefined;
        paint();
    }
    function start() {
        if (running || !document.documentElement) return;
        running = true;
        suspended = false;
        root = document.createElement('div');
        root.style.cssText =
            'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden';
        overlay = root.attachShadow({ mode: 'closed' });
        style = document.createElement('style');
        style.textContent =
            '.outline{box-sizing:border-box;position:absolute;pointer-events:none;border:2px solid #4f69ff;border-radius:2px}.selected{background:#4f69ff15}.saved{border-width:1px}button{all:initial;box-sizing:border-box;position:absolute;pointer-events:auto;width:24px;height:24px;border-radius:12px;background:#4f69ff;color:white;text-align:center;font:bold 13px/24px system-ui;cursor:pointer}button:focus-visible{outline:2px solid white}';
        overlay.append(style);
        document.documentElement.append(root);
        cursorStyle = document.documentElement.style.cursor;
        setCursor('comment');
        observer ??= new MutationObserver(checkMutations);
        observer.observe(document.documentElement, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
        });
        window.addEventListener('pointercancel', reset, true);
        for (const event of ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart'])
            window.addEventListener(event, stopActivating, true);
        window.addEventListener('blur', reset);
        window.addEventListener('scroll', layoutChanged, true);
        window.addEventListener('resize', layoutChanged);
        paint();
    }
    function checkMutations(records: MutationRecord[]) {
        const external = records.filter(
            record =>
                record.target !== root &&
                !(record.target === document.documentElement && record.attributeName === 'style') &&
                !(
                    record.type === 'childList' &&
                    [...record.addedNodes, ...record.removedNodes].every(node => node === root)
                )
        );
        if (external.length) changed(external);
    }
    function stop() {
        if (!running) return;
        running = false;
        window.removeEventListener('pointercancel', reset, true);
        for (const event of ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart'])
            window.removeEventListener(event, stopActivating, true);
        window.removeEventListener('blur', reset);
        window.removeEventListener('scroll', layoutChanged, true);
        window.removeEventListener('resize', layoutChanged);
        // Drain our own mutation records, but keep observing page-owned changes while inactive
        // so restoring a chat cannot resurrect a stale marker.
        if (observer) checkMutations(observer.takeRecords());
        root?.remove();
        if (observer) checkMutations(observer.takeRecords());
        root = undefined;
        overlay = undefined;
        setCursor(null);
        clearOwnedSelection();
        current = undefined;
        gesture = undefined;
        hover = undefined;
        preview = [];
        visible = [];
        pending = {};
    }
    return {
        start,
        stop,
        pointer,
        space,
        bind(input) {
            if (observer) checkMutations(observer.takeRecords());
            const anchor = selections.get(input.sequence);
            if (!anchor || !anchorRects(anchor).length) return false;
            markerAnchors.set(input.id, anchor);
            if (markerAnchors.size > 256) markerAnchors.delete(markerAnchors.keys().next().value!);
            return true;
        },
        dismiss() {
            current = undefined;
            preview = [];
            clearOwnedSelection();
            paint();
        },
        poll() {
            const result = pending;
            pending = {};
            return result;
        },
        markers(markers) {
            if (observer) checkMutations(observer.takeRecords());
            visible = markers.slice(0, 8);
            for (const marker of visible) {
                if (marker.sequence !== undefined) {
                    const anchor = selections.get(marker.sequence);
                    if (anchor) markerAnchors.set(marker.id, anchor);
                    if (current?.selection.sequence === marker.sequence) {
                        current = undefined;
                        clearOwnedSelection();
                    }
                }
            }
            paint();
        },
        verify(seq) {
            if (observer) checkMutations(observer.takeRecords());
            if (
                !running ||
                !root?.isConnected ||
                hasSensitiveSurface() ||
                !current ||
                seq !== current.selection.sequence ||
                current.scrollX !== scrollX ||
                current.scrollY !== scrollY
            )
                return false;
            const vp = snapshot();
            if (vp.width !== current.selection.viewport.width || vp.height !== current.selection.viewport.height)
                return false;
            const rects = anchorRects(current.anchor);
            const target = current.selection.target;
            return JSON.stringify(rects) === JSON.stringify(target.kind === 'element' ? [target.rect] : target.rects);
        },
    };
}

const KEY = '__clowdyAnnotationGuestV1';
/** Only fixed actions with JSON data are evaluated in the isolated guest world. */
export function annotationGuestScript(
    action: 'install' | 'poll' | 'stop' | 'markers' | 'verify' | 'pointer' | 'space' | 'bind' | 'dismiss',
    data?: AnnotationGuestMarker[] | number | AnnotationGuestPointer | boolean | AnnotationGuestBind
): string {
    const reference = 'globalThis[' + JSON.stringify(KEY) + ']';
    switch (action) {
        case 'install':
            return `(${reference} ??= (${guestController.toString()})()).start()`;
        case 'stop':
            return `${reference}?.stop()`;
        case 'poll':
            return `${reference}?.poll()`;
        case 'markers':
            return `${reference}?.markers(${JSON.stringify(data ?? [])})`;
        case 'bind':
            return `${reference}?.bind(${JSON.stringify(data)}) ?? false`;
        case 'dismiss':
            return `${reference}?.dismiss()`;
        case 'pointer':
            return `${reference}?.pointer(${JSON.stringify(data)})`;
        case 'space':
            return `${reference}?.space(${JSON.stringify(data)})`;
        case 'verify':
            return `${reference}?.verify(${JSON.stringify(data)}) ?? false`;
    }
}
