import type { BrowserAnnotation } from '@clowdy/protocol';

type Target = BrowserAnnotation['target'];
type Rect = Extract<Target, { kind: 'element' }>['rect'];
type Viewport = BrowserAnnotation['viewport'];
export type AnnotationGuestMarker = { id: string; target: Target; sequence?: number };
export type AnnotationGuestSelection = { sequence: number; target: Target; viewport: Viewport };
export type AnnotationGuestBind = { id: string; sequence: number };
export type AnnotationGuestModifiers = { shift: boolean; forceElement?: boolean };
export type AnnotationGuestPointer = AnnotationGuestModifiers & {
    phase: 'down' | 'move' | 'up';
    x: number;
    y: number;
    button: number;
    visualScale?: number;
};
export type AnnotationGuestPoll = {
    selection?: AnnotationGuestSelection;
    markerId?: string;
    markerAnchor?: { x: number; y: number; viewport: Viewport };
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
    position(id: string): { x: number; y: number; viewport: Viewport } | null | undefined;
    modifiers(input: AnnotationGuestModifiers): void;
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
    let cursorNode: HTMLDivElement | undefined;
    let visualScale = 1;
    let pending: AnnotationGuestPoll = {};
    let current: { selection: AnnotationGuestSelection; anchor: Anchor; scrollX: number; scrollY: number } | undefined;
    const selections = new Map<number, Anchor>();
    const markerAnchors = new Map<string, Anchor>();
    let visible: AnnotationGuestMarker[] = [];
    let hover: Element | undefined;
    let lastPointer: { x: number; y: number } | undefined;
    let modifierState: AnnotationGuestModifiers = { shift: false };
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
    let editingMarker = false;
    let markerHits: { id: string; x: number; y: number }[] = [];
    const excluded =
        'input, textarea, select, option, iframe, frame, object, embed, [contenteditable]:not([contenteditable="false"])';
    const snapshot = () => ({ width: innerWidth, height: innerHeight });
    const rect = (r: DOMRect): Rect => ({ x: r.x, y: r.y, width: r.width, height: r.height });
    const positive = (r: Rect) => r.width > 0 && r.height > 0 && Object.values(r).every(Number.isFinite);
    const safe = (element: Element | null): element is Element =>
        !!element &&
        element !== root &&
        element !== document.documentElement &&
        element !== document.body &&
        !element.closest(excluded);
    const textParentSafe = (element: Element | null) => element === document.body || safe(element);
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
                const element = hitAt(x, y) ?? document.body;
                if (!element) return [];
                found.push({
                    element,
                    rect: documentRect(rect(element.getBoundingClientRect())),
                    x: x + scrollX,
                    y: y + scrollY,
                });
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
                textParentSafe(range.startContainer.parentElement) &&
                textParentSafe(range.endContainer.parentElement)
                ? Array.from(range.getClientRects(), rect).filter(positive).slice(0, 32)
                : [];
        }
        // An arbitrary region need not be attached to a single DOM node. Refuse relocation
        // when viewport or sampled document geometry differs. Normal top-level scrolling
        // translates document-relative coordinates; fixed layers and nested scroll remain ambiguous.
        if (
            anchor.regionEpoch !== regionEpoch ||
            anchor.viewport.width !== innerWidth ||
            anchor.viewport.height !== innerHeight ||
            anchor.samples.some(sample => {
                const x = sample.x - scrollX;
                const y = sample.y - scrollY;
                const visible = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
                return (
                    !sample.element.isConnected ||
                    (visible && (hitAt(x, y) ?? document.body) !== sample.element) ||
                    JSON.stringify(documentRect(rect(sample.element.getBoundingClientRect()))) !==
                        JSON.stringify(sample.rect)
                );
            })
        )
            return [];
        return anchor.rects.map(viewportRect);
    }
    const intersect = (r: Rect) => r.x + r.width > 0 && r.y + r.height > 0 && r.x < innerWidth && r.y < innerHeight;
    function box(r: Rect, extra = 'hover') {
        const div = document.createElement('div');
        div.className = 'outline ' + extra;
        div.style.cssText = 'left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
        overlay?.append(div);
    }
    function elementLabel(element: Element, r: Rect) {
        if (!overlay || !positive(r) || !intersect(r)) return;
        const label = document.createElement('div');
        label.className = 'element-label';
        const classes: string[] = [];
        for (let index = 0; index < Math.min(8, element.classList.length) && classes.length < 3; index++) {
            const value = element.classList.item(index);
            if (value && value.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(value)) classes.push('.' + value.slice(0, 24));
        }
        label.textContent =
            element.tagName.toLowerCase().slice(0, 24) +
            classes.join('') +
            '  ' +
            Math.round(r.width) +
            ' × ' +
            Math.round(r.height);
        overlay.append(label);
        const width = label.getBoundingClientRect().width;
        const height = label.getBoundingClientRect().height;
        label.style.left = Math.max(0, Math.min(innerWidth - width, r.x)) + 'px';
        label.style.top = Math.max(0, Math.min(innerHeight - height, r.y >= height ? r.y - height : r.y + 2)) + 'px';
    }
    function paint() {
        if (!overlay || !root) return;
        root.style.display = suspended ? 'none' : 'block';
        for (const node of Array.from(overlay.children)) if (node !== style && node !== cursorNode) node.remove();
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
                pending.markerAnchor = { x: rs[0]!.x, y: rs[0]!.y, viewport: snapshot() };
            });
            overlay.append(button);
        }
        const nativeText = hasOwnedSelection();
        if (current && !(current.anchor.kind === 'text' && nativeText)) {
            const anchor = current.anchor;
            const rects = anchorRects(anchor);
            rects.forEach(r => box(r, 'selected-element'));
            if (anchor.kind === 'element' && rects[0]) elementLabel(anchor.element, rects[0]);
        }
        if (preview.length) preview.forEach(r => box(r, 'selected'));
        else if (!current && !editingMarker && hover && hover.isConnected && !gesture) {
            const r = rect(hover.getBoundingClientRect());
            box(r);
            elementLabel(hover, r);
        }
    }
    const suppress = (event: Event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    const ownTarget = (event: Event) => event.target === root;
    function position(x: number, y: number) {
        const caret = document.caretPositionFromPoint?.(x, y);
        if (!caret || caret.offsetNode.nodeType !== Node.TEXT_NODE || !textParentSafe(caret.offsetNode.parentElement))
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
    function setCursor(cursor: 'comment' | 'text' | 'crosshair' | null) {
        if (cursorNode) {
            cursorNode.dataset.kind = cursor ?? '';
            if (lastPointer)
                cursorNode.style.transform = `translate(${lastPointer.x}px, ${lastPointer.y}px) scale(${visualScale})`;
        }
        if (currentCursor === (cursor ?? '')) return;
        currentCursor = cursor ?? '';
        const value = cursor === 'comment' || cursor === 'text' ? 'none' : cursor;
        // Temporarily replace the native cursor only while our fixed, pointer-events:none glyph is active.
        try {
            if (value) {
                cursorSheet ??= new CSSStyleSheet();
                cursorSheet.replaceSync(`html, html * { cursor: ${value} !important; }`);
                if (!document.adoptedStyleSheets.includes(cursorSheet))
                    document.adoptedStyleSheets = [...document.adoptedStyleSheets, cursorSheet];
            } else if (cursorSheet) {
                document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== cursorSheet);
            }
        } catch {
            document.documentElement.style.cursor = value ?? cursorStyle;
        }
    }
    function leave() {
        lastPointer = undefined;
        hover = undefined;
        setCursor(null);
        paint();
    }
    function updateHover(force = false) {
        if (suspended) return;
        const point = lastPointer;
        const text = !!point && !modifierState.forceElement && !!position(point.x, point.y);
        const nextHover = point && !modifierState.shift && !text ? elementAt(point.x, point.y) : undefined;
        const nextCursor = !point
            ? null
            : modifierState.shift
              ? 'crosshair'
              : current || editingMarker
                ? null
                : text
                  ? 'text'
                  : 'comment';
        const changed = hover !== nextHover || currentCursor !== (nextCursor ?? '');
        hover = nextHover;
        setCursor(nextCursor);
        // A move inside the same target changes only the cursor's transform, not its labels or markers.
        if (force || changed) paint();
    }
    function modifiers(input: AnnotationGuestModifiers) {
        modifierState = input;
        updateHover();
    }
    function begin(e: PointerEvent) {
        if (!e.isTrusted || suspended || ownTarget(e)) return;
        suppress(e);
        if (e.button !== 0) return;
        const element = hitAt(e.clientX, e.clientY) ?? document.body;
        if (!element) return;
        gesture = {
            x: e.clientX,
            y: e.clientY,
            element,
            text: e.shiftKey || modifierState.forceElement ? undefined : position(e.clientX, e.clientY),
            append: e.shiftKey,
        };
        preview = [];
        clearOwnedSelection();
    }
    function move(e: PointerEvent) {
        if (!e.isTrusted || suspended || ownTarget(e)) return;
        if (!gesture) {
            updateHover();
            return;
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
                    ? current.anchor
                    : undefined;
            if (!positive(r) || (previous?.rects.length ?? 0) >= 32) {
                paint();
                return;
            }
            const samples = regionSamples([r]);
            if (!samples.length) {
                paint();
                return;
            }
            const rects = [...(previous?.rects ?? []), documentRect(r)];
            anchor = {
                kind: 'regions',
                rects,
                samples: [...(previous?.samples ?? []), ...samples],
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
            if (start.append || !safe(start.element)) {
                paint();
                return;
            }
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
        updateHover(true);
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
        if (suspended) {
            setCursor(null);
            paint();
        } else {
            // Restore the annotation's native text highlight only if normal interaction
            // did not create a different text selection while Space was held.
            const anchor = current?.anchor;
            const native = getSelection();
            if (anchor?.kind === 'text' && (!native || native.isCollapsed) && anchorRects(anchor).length)
                drawRange(
                    { node: anchor.start, offset: anchor.startOffset },
                    { node: anchor.end, offset: anchor.endOffset }
                );
            updateHover(true);
        }
    }
    function pointer(input: AnnotationGuestPointer) {
        if (observer) checkMutations(observer.takeRecords());
        if (!running || !root?.isConnected || !Number.isFinite(input.x) || !Number.isFinite(input.y)) return;
        lastPointer = { x: input.x, y: input.y };
        visualScale = input.visualScale ?? 1;
        if (suspended) return;
        // Track motion directly; only the two glyph parts animate, not this hotspot.
        if (cursorNode) cursorNode.style.transform = `translate(${input.x}px, ${input.y}px) scale(${visualScale})`;
        if (modifierState.shift !== input.shift || !!modifierState.forceElement !== !!input.forceElement) {
            modifiers(input);
        }
        const hit = () =>
            markerHits.find(
                marker =>
                    input.x >= marker.x && input.x <= marker.x + 24 && input.y >= marker.y && input.y <= marker.y + 24
            )?.id;
        if (input.phase === 'down') {
            markerPressed = input.shift ? undefined : hit();
            if (markerPressed) return;
        }
        if (input.phase === 'up' && markerPressed) {
            if (markerPressed === hit()) {
                editingMarker = true;
                updateHover(true);
                pending.markerId = markerPressed;
                const marker = markerHits.find(item => item.id === markerPressed)!;
                pending.markerAnchor = { x: marker.x, y: marker.y, viewport: snapshot() };
            }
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
        if (input.phase === 'down') {
            updateHover();
            begin(event);
        } else if (input.phase === 'move') move(event);
        else if (input.phase === 'up') finish(event);
    }
    function reset() {
        if (gesture) clearOwnedSelection();
        suspended = false;
        modifierState = { shift: false };
        lastPointer = undefined;
        markerPressed = undefined;
        gesture = undefined;
        preview = [];
        hover = undefined;
        setCursor(null);
        paint();
    }
    function blur() {
        if (gesture) clearOwnedSelection();
        gesture = undefined;
        markerPressed = undefined;
        preview = [];
        updateHover(true);
    }
    function mouseOut(e: MouseEvent) {
        if (!e.relatedTarget) leave();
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
                if (pending.markerId === id) {
                    delete pending.markerId;
                    delete pending.markerAnchor;
                }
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
            '.outline{box-sizing:border-box;position:absolute;pointer-events:none;border:2px solid #d97348;border-radius:2px}.hover{border:1px solid #d97348b8;background:#d9734815}.selected{background:#d9734815}.selected-element{border-width:2px;background:none}.saved{border-width:1px}.element-label{position:absolute;box-sizing:border-box;pointer-events:none;max-width:min(240px,100%);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border-radius:3px 3px 0 0;padding:2px 5px;background:#d97348;color:#21150e;font:11px/14px system-ui}button{all:initial;box-sizing:border-box;position:absolute;pointer-events:auto;width:24px;height:24px;border-radius:12px;background:#d97348;color:white;border:1px solid white;box-shadow:0 1px 3px #0006;text-align:center;font:bold 13px/24px system-ui;cursor:inherit}button:focus-visible{outline:2px solid white}';
        style.textContent +=
            '.annotation-cursor{position:absolute;left:0;top:0;width:0;height:0;z-index:1;pointer-events:none;transform-origin:0 0}' +
            '.annotation-cursor:not([data-kind="comment"]):not([data-kind="text"]){visibility:hidden}' +
            '.bubble,.caret{position:absolute;display:block;pointer-events:none;transition:transform 140ms cubic-bezier(.2,0,0,1),opacity 120ms ease-out}' +
            '.bubble{width:20px;height:20px;background:#d97348;border:1.5px solid white;box-sizing:border-box;border-radius:50% 50% 50% 3px;box-shadow:0 1px 3px #0006;transform-origin:0 100%;transform:translate(-1px,-19px)}' +
            '.caret{width:2px;height:20px;left:-1px;top:-10px;background:#242321;box-shadow:0 0 0 1px white;opacity:0;transform:scale(.6);transform-origin:center}' +
            '.caret:before,.caret:after{content:"";position:absolute;left:-3px;width:8px;height:2px;background:#242321;box-shadow:0 0 0 1px white;border-radius:1px}.caret:before{top:0}.caret:after{bottom:0}' +
            '.annotation-cursor[data-kind="text"] .bubble{transform:translate(5px,-8px) scale(.55)}' +
            '.annotation-cursor[data-kind="text"] .caret{opacity:1;transform:scale(1)}' +
            '@media(prefers-reduced-motion:reduce){.bubble,.caret{transition:none}}';
        cursorNode = document.createElement('div');
        cursorNode.className = 'annotation-cursor';
        const bubble = document.createElement('span');
        bubble.className = 'bubble';
        const caret = document.createElement('span');
        caret.className = 'caret';
        cursorNode.append(bubble, caret);
        overlay.append(style, cursorNode);
        document.documentElement.append(root);
        cursorStyle = document.documentElement.style.cursor;
        setCursor(null);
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
        window.addEventListener('blur', blur);
        window.addEventListener('mouseout', mouseOut, true);
        document.addEventListener('mouseleave', leave);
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
        window.removeEventListener('blur', blur);
        window.removeEventListener('mouseout', mouseOut, true);
        document.removeEventListener('mouseleave', leave);
        window.removeEventListener('scroll', layoutChanged, true);
        window.removeEventListener('resize', layoutChanged);
        // Drain our own mutation records, but keep observing page-owned changes while inactive
        // so restoring a chat cannot resurrect a stale marker.
        if (observer) checkMutations(observer.takeRecords());
        root?.remove();
        if (observer) checkMutations(observer.takeRecords());
        root = undefined;
        overlay = undefined;
        cursorNode = undefined;
        lastPointer = undefined;
        modifierState = { shift: false };
        visualScale = 1;
        setCursor(null);
        clearOwnedSelection();
        current = undefined;
        editingMarker = false;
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
        modifiers,
        position(id) {
            if (observer) checkMutations(observer.takeRecords());
            const anchor = markerAnchors.get(id);
            if (!anchor) return undefined;
            const rects = anchorRects(anchor);
            if (!rects.length) return undefined;
            const visible = rects.filter(intersect);
            if (!visible.length) return null;
            const editingPending = current?.anchor === anchor;
            const r = editingPending ? visible.at(-1)! : visible[0]!;
            return {
                x: Math.max(
                    0,
                    Math.min(
                        innerWidth,
                        editingPending ? r.x + r.width : Math.max(0, Math.min(innerWidth - 24, r.x)) + 24
                    )
                ),
                y: Math.max(
                    0,
                    Math.min(
                        innerHeight,
                        editingPending ? r.y + r.height : Math.max(0, Math.min(innerHeight - 24, r.y)) + 24
                    )
                ),
                viewport: snapshot(),
            };
        },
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
            editingMarker = false;
            preview = [];
            clearOwnedSelection();
            updateHover(true);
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
    action:
        | 'install'
        | 'poll'
        | 'stop'
        | 'markers'
        | 'verify'
        | 'pointer'
        | 'space'
        | 'modifiers'
        | 'position'
        | 'bind'
        | 'dismiss',
    data?:
        | AnnotationGuestMarker[]
        | string
        | number
        | AnnotationGuestPointer
        | AnnotationGuestModifiers
        | boolean
        | AnnotationGuestBind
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
        case 'position':
            return `${reference}?.position(${JSON.stringify(data)})`;
        case 'modifiers':
            return `${reference}?.modifiers(${JSON.stringify(data)})`;
        case 'space':
            return `${reference}?.space(${JSON.stringify(data)})`;
        case 'verify':
            return `${reference}?.verify(${JSON.stringify(data)}) ?? false`;
    }
}
