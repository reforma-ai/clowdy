import type { BrowserAnnotation } from '@clowdy/protocol';

type Target = BrowserAnnotation['target'];
type Rect = Extract<Target, { kind: 'element' }>['rect'];
type Viewport = BrowserAnnotation['viewport'];
export type AnnotationGuestMarker = { id: string; target: Target; sequence?: number };
export type AnnotationGuestSelection = {
    sequence: number;
    scrollX: number;
    scrollY: number;
    layoutEpoch: number;
    target: Target;
    viewport: Viewport;
    pin: { x: number; y: number; viewport: Viewport };
};
export type AnnotationGuestBind = { id: string; sequence: number };
export type AnnotationGuestPoint = { x: number; y: number; visualScale: number };
export type AnnotationGuestPointer = {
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
          pinFocus?: { node: Node; offset: number; dx: number; dy: number };
      }
    | {
          kind: 'regions';
          rects: Rect[];
          viewport: Viewport;
          scrollX: number;
          scrollY: number;
          regionEpoch: number;
          samples: RegionSample[];
          /** The fixed corner opposite the pin, in document coordinates; only single regions are resizable. */
          corner?: { x: number; y: number };
      }
) & { invalid?: boolean; pin?: { x: number; y: number }; pinOffset?: { x: number; y: number } };
type Point = { x: number; y: number };

type Controller = {
    start(accent?: string): void;
    theme(accent: string): void;
    stop(): void;
    poll(): AnnotationGuestPoll;
    markers(markers: AnnotationGuestMarker[]): void;
    verify(sequence: number): boolean;
    pointer(
        input: AnnotationGuestPointer
    ): { id: string; position: { x: number; y: number; viewport: Viewport } } | null | undefined;
    dragPin(input: AnnotationGuestPointer & { id?: string }): boolean | 'changed';
    select(sequence: number | null): void;
    revert(): void;
    space(held: boolean, point?: AnnotationGuestPoint | null): void;
    position(id: string): { x: number; y: number; viewport: Viewport } | null | undefined;
    bind(input: AnnotationGuestBind): boolean;
    dismiss(point?: AnnotationGuestPoint): void;
    editor(id?: string): void;
    evidence(hidden: boolean): Promise<void>;
};

// This complete function is serialized into the isolated world; no app API is made available to the guest.
function guestController(): Controller {
    let running = false;
    let suspended = false;
    let evidenceHidden = false;
    // Observe document layout changes even while annotation mode is off. These listeners never alter the page.
    let layoutEpoch = 0;
    window.addEventListener('scroll', () => layoutEpoch++, true);
    window.addEventListener('resize', () => layoutEpoch++);
    let regionEpoch = 0;
    let sequence = 0;
    let root: HTMLElement | undefined;
    let overlay: ShadowRoot | undefined;
    let style: HTMLStyleElement | undefined;
    let cursorNode: HTMLDivElement | undefined;
    let draftPin: { anchor: Anchor; node: HTMLDivElement } | undefined;
    const animatedPins = new WeakSet<Anchor>();
    const savedPins = new Map<string, HTMLButtonElement>();
    let visualScale = 1;
    let pending: AnnotationGuestPoll = {};
    type Current = {
        selection: AnnotationGuestSelection;
        anchor: Anchor;
        scrollX: number;
        scrollY: number;
        pinFromText: boolean;
        /** The draft or saved comment this selection belongs to, once known. */
        id?: string;
    };
    let current: Current | undefined;
    // Every committed selection, so a refused or failed retarget can return to the accepted one.
    const history = new Map<number, Current>();
    let retargetPrevious: { value: Current | undefined } | undefined;
    let editingId: string | undefined;
    const selections = new Map<number, Anchor>();
    const markerAnchors = new Map<string, Anchor>();
    let visible: AnnotationGuestMarker[] = [];
    let hover: Element | undefined;
    let lastPointer: { x: number; y: number } | undefined;
    let gesture: { x: number; y: number; element: Element; text?: { node: Node; offset: number } } | undefined;
    let preview: Rect[] = [];
    let observer: MutationObserver | undefined;
    let cursorStyle = '';
    let cursorSheet: CSSStyleSheet | undefined;
    let selectionSheet: CSSStyleSheet | undefined;
    let selectionAccent = '';
    let accent = '#6d6af8';
    let currentCursor = '';
    let nativeOwned: { anchor: Node; focus: Node; anchorOffset: number; focusOffset: number } | undefined;
    let markerPressed: string | undefined;
    let editingMarker = false;
    let pinDrag:
        | {
              anchor: Anchor;
              id?: string;
              x: number;
              y: number;
              offsetX: number;
              offsetY: number;
              pinX: number;
              pinY: number;
              /** Element pins: the droplet tip while it moves, and the element under it. */
              tip?: Point;
              drop?: Element;
              /** Region resizing: which handle moves, where it started (viewport) and the fixed corner (document). */
              handle?: 'pin' | 'corner';
              start?: Point;
              fixed?: Point;
              candidate?: Anchor;
          }
        | undefined;
    const MIN_REGION = 8;
    let markerHits: {
        id: string;
        x: number;
        y: number;
        size: number;
        node: HTMLButtonElement;
        pin: { x: number; y: number; viewport: Viewport };
    }[] = [];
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
        const classes: string[] = [];
        for (let index = 0; index < Math.min(8, element.classList.length) && classes.length < 3; index++) {
            const value = element.classList.item(index);
            if (value && value.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(value)) classes.push('.' + value.slice(0, 24));
        }
        const label = (text: string, top: boolean) => {
            const node = document.createElement('div');
            node.className = 'element-label ' + (top ? 'element-tag' : 'element-size');
            node.textContent = text;
            overlay!.append(node);
            const width = node.getBoundingClientRect().width;
            const height = node.getBoundingClientRect().height;
            const x = top ? r.x : r.x + (r.width - width) / 2;
            const y = top ? r.y - height - 2 : r.y + r.height + 2;
            // When the normal edge is clipped, use a side lane before covering the element.
            if (y < 0 || y + height > innerHeight) {
                const right = r.x + r.width + 2;
                const left = r.x - width - 2;
                if (right + width <= innerWidth || left >= 0) {
                    node.style.left = (right + width <= innerWidth ? right : left) + 'px';
                    node.style.top =
                        Math.max(0, Math.min(innerHeight - height, top ? r.y : r.y + r.height - height)) + 'px';
                    return;
                }
            }
            node.style.left = Math.max(0, Math.min(innerWidth - width, x)) + 'px';
            node.style.top = Math.max(0, Math.min(innerHeight - height, y)) + 'px';
        };
        label(element.tagName.toLowerCase().slice(0, 24) + classes.join(''), true);
        label(Math.round(r.width) + ' × ' + Math.round(r.height), false);
    }
    function caretRect(node: Node, offset: number): DOMRect | undefined {
        try {
            const caret = document.createRange();
            caret.setStart(node, offset);
            caret.collapse(true);
            const r = caret.getBoundingClientRect();
            if (r.height > 0 && Number.isFinite(r.x) && Number.isFinite(r.y)) return r;
        } catch {
            // A detached or non-rendered caret is not a safe live reference.
        }
        return undefined;
    }
    function pinPosition(anchor: Anchor) {
        if (!anchor.pin || !anchorRects(anchor).length) return undefined;
        const size = 24 * visualScale;
        // A dragged element pin follows the pointer until the drop decides its element.
        if (pinDrag?.tip && pinDrag.anchor === anchor)
            return {
                x: Math.max(0, Math.min(innerWidth - size, pinDrag.tip.x)),
                y: Math.max(size, Math.min(innerHeight, pinDrag.tip.y)),
                viewport: snapshot(),
            };
        let { x, y } = anchor.pin;
        if (anchor.kind === 'element') {
            const r = anchor.element.getBoundingClientRect();
            x = r.x + r.width * x;
            y = r.y + r.height * y;
        } else {
            const focus = anchor.kind === 'text' ? anchor.pinFocus : undefined;
            const caret = focus && caretRect(focus.node, focus.offset);
            if (focus && caret) {
                x = caret.x + focus.dx;
                y = caret.y + focus.dy;
            } else {
                x -= scrollX;
                y -= scrollY;
            }
        }
        x += anchor.pinOffset?.x ?? 0;
        y += anchor.pinOffset?.y ?? 0;
        if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
        return {
            x: Math.max(0, Math.min(innerWidth - size, x)),
            y: Math.max(size, Math.min(innerHeight, y)),
            viewport: snapshot(),
        };
    }
    /** The round handle's viewport point: the corner opposite the pin of a single live region. */
    function regionCorner(anchor: Anchor): Point | undefined {
        if (anchor.kind !== 'regions' || anchor.rects.length !== 1 || !anchor.corner || !anchor.pin) return undefined;
        if (!anchorRects(anchor).length) return undefined;
        return { x: anchor.corner.x - scrollX, y: anchor.corner.y - scrollY };
    }
    function paintHandle(anchor: Anchor) {
        const corner = !gesture && overlay ? regionCorner(anchor) : undefined;
        if (!corner || corner.x < 0 || corner.y < 0 || corner.x > innerWidth || corner.y > innerHeight) return;
        const size = 12 * visualScale;
        const node = document.createElement('div');
        node.className = 'region-handle';
        node.style.cssText = `left:${corner.x - size / 2}px;top:${corner.y - size / 2}px;width:${size}px;height:${size}px`;
        overlay!.append(node);
    }
    /** Move one corner of a region inside the viewport, keeping it at least MIN_REGION from the fixed one. */
    function resizeCorner(fixed: Point, point: Point): Point {
        const axis = (value: number, origin: number, limit: number) => {
            let next = Math.max(0, Math.min(limit, value));
            if (Math.abs(next - origin) < MIN_REGION) next = origin + (next >= origin ? MIN_REGION : -MIN_REGION);
            if (next > limit) next = origin - MIN_REGION;
            if (next < 0) next = origin + MIN_REGION;
            return next;
        };
        return { x: axis(point.x, fixed.x, innerWidth), y: axis(point.y, fixed.y, innerHeight) };
    }
    function resizedRegion(drag: NonNullable<typeof pinDrag>, input: Point): Anchor {
        const fixed = { x: drag.fixed!.x - scrollX, y: drag.fixed!.y - scrollY };
        const moving = resizeCorner(fixed, {
            x: drag.start!.x + input.x - drag.x,
            y: drag.start!.y + input.y - drag.y,
        });
        const area = {
            x: Math.min(fixed.x, moving.x),
            y: Math.min(fixed.y, moving.y),
            width: Math.abs(moving.x - fixed.x),
            height: Math.abs(moving.y - fixed.y),
        };
        const movingDocument = { x: moving.x + scrollX, y: moving.y + scrollY };
        return {
            kind: 'regions',
            rects: [documentRect(area)],
            samples: [],
            viewport: snapshot(),
            regionEpoch,
            scrollX,
            scrollY,
            pin: drag.handle === 'pin' ? movingDocument : drag.fixed,
            corner: drag.handle === 'pin' ? drag.fixed : movingDocument,
        };
    }
    function paintPin(anchor: Anchor, marker?: AnnotationGuestMarker) {
        const pin = pinPosition(anchor);
        if (!pin || !overlay) {
            if (!marker && draftPin?.anchor === anchor) {
                draftPin.node.remove();
                draftPin = undefined;
            }
            return;
        }
        const size = 24 * visualScale;
        const existing = marker ? savedPins.get(marker.id) : draftPin?.anchor === anchor ? draftPin.node : undefined;
        const node = existing ?? document.createElement(marker ? 'button' : 'div');
        node.className = 'annotation-pin';
        node.style.cssText = `left:${pin.x}px;top:${pin.y - size}px;width:${size}px;height:${size}px;font-size:${13 * visualScale}px;line-height:${marker ? 'normal' : `${size}px`}`;
        if (marker && node instanceof HTMLButtonElement) {
            node.type = 'button';
            node.textContent = String(visible.indexOf(marker) + 1);
            node.setAttribute('aria-label', 'Edit browser comment ' + node.textContent);
            markerHits.push({ id: marker.id, x: pin.x, y: pin.y - size, size, pin, node });
            savedPins.set(marker.id, node);
            if (!existing)
                node.addEventListener('click', event => {
                    if (!running || suspended || !event.isTrusted) return;
                    suppress(event);
                    editingMarker = true;
                    editingId = marker.id;
                    pending.markerId = marker.id;
                    pending.markerAnchor = markerHits.find(item => item.id === marker.id)?.pin;
                    updateHover(true);
                });
        }
        if (!marker && node instanceof HTMLDivElement) {
            // A changed saved comment keeps its number while its new selection is pending.
            const index = visible.findIndex(item => item.id === (pinDrag?.id ?? current?.id));
            node.textContent = index >= 0 ? String(index + 1) : '';
            if (!animatedPins.has(anchor)) {
                animatedPins.add(anchor);
                node.dataset.enter = current?.pinFromText ? 'text' : 'comment';
            }
            draftPin = { anchor, node };
        }
        if (!existing) overlay.append(node);
    }
    function paint() {
        if (!overlay || !root) return;
        root.style.display = suspended || evidenceHidden ? 'none' : 'block';
        const display = pinDrag?.candidate ?? current?.anchor;
        if (draftPin && (suspended || display !== draftPin.anchor || gesture)) {
            draftPin.node.remove();
            draftPin = undefined;
        }
        const retained = new Set(savedPins.values());
        for (const node of Array.from(overlay.children))
            if (
                node !== style &&
                node !== cursorNode &&
                node !== draftPin?.node &&
                !retained.has(node as HTMLButtonElement)
            )
                node.remove();
        markerHits = [];
        if (suspended) {
            for (const node of savedPins.values()) node.remove();
            savedPins.clear();
            return;
        }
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
        // A saved comment whose selection is being changed is drawn from its candidate instead.
        const replaced = pinDrag?.candidate ? pinDrag.id : current?.id;
        for (const marker of visible) {
            const anchor = markerAnchors.get(marker.id);
            if (!anchor || marker.id === replaced) continue;
            const rs = anchorRects(anchor).filter(intersect);
            if (anchor.kind !== 'text') rs.forEach(r => box(r, 'saved'));
            paintPin(anchor, marker);
        }
        for (const [id, node] of savedPins) {
            if (!markerHits.some(marker => marker.id === id)) {
                node.remove();
                savedPins.delete(id);
            }
        }
        syncMarkerHover();
        if (display) {
            const anchor = display;
            const rects = anchorRects(anchor);
            // Text is represented only by its native selection; never draw a rectangle over its glyphs.
            if (anchor.kind !== 'text') {
                rects.forEach(r => box(r, 'selected-element'));
                if (anchor.kind === 'element' && rects[0] && !pinDrag?.tip) elementLabel(anchor.element, rects[0]);
            }
            if (!gesture) paintPin(anchor);
            paintHandle(anchor);
        } else if (editingMarker && editingId) {
            const anchor = markerAnchors.get(editingId);
            if (anchor) paintHandle(anchor);
        }
        if (pinDrag?.drop?.isConnected) {
            const r = rect(pinDrag.drop.getBoundingClientRect());
            box(r, 'drop');
            elementLabel(pinDrag.drop, r);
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
    function syncOwnedSelection() {
        if (hasOwnedSelection()) {
            selectionSheet ??= new CSSStyleSheet();
            selectionSheet.replaceSync(
                `::selection { background-color: ${evidenceHidden ? 'transparent' : `${accent}55`} !important; color: inherit !important; }`
            );
            if (!document.adoptedStyleSheets.includes(selectionSheet))
                document.adoptedStyleSheets = [...document.adoptedStyleSheets, selectionSheet];
        } else if (selectionSheet) {
            document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== selectionSheet);
        }
    }
    function clearOwnedSelection() {
        if (hasOwnedSelection()) getSelection()?.removeAllRanges();
        nativeOwned = undefined;
        syncOwnedSelection();
    }
    function theme(value: string) {
        accent = value === '#8c8afa' ? '#8c8afa' : '#6d6af8';
        root?.style.setProperty('--annotation-accent', accent);
        syncOwnedSelection();
    }
    function drawRange(start: { node: Node; offset: number }, end: { node: Node; offset: number }) {
        try {
            const native = getSelection();
            if (!native) return undefined;
            native.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
            nativeOwned = { anchor: start.node, focus: end.node, anchorOffset: start.offset, focusOffset: end.offset };
            syncOwnedSelection();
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
    function setCursor(cursor: 'comment' | 'text' | 'pointer' | 'grab' | 'grabbing' | null) {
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
    function markerAt(point: { x: number; y: number }) {
        return markerHits.findLast(
            marker =>
                point.x >= marker.x &&
                point.x <= marker.x + marker.size &&
                point.y >= marker.y &&
                point.y <= marker.y + marker.size
        );
    }
    function syncMarkerHover() {
        const marker = !current && !editingMarker && !gesture && lastPointer ? markerAt(lastPointer) : undefined;
        for (const hit of markerHits) hit.node.toggleAttribute('data-hovered', hit === marker);
        return marker;
    }
    function updateHover(force = false) {
        if (suspended) return;
        const point = lastPointer;
        const marker = syncMarkerHover();
        const text = !!point && !marker && !!position(point.x, point.y);
        const nextHover = point && !marker ? elementAt(point.x, point.y) : undefined;
        const nextCursor = !point
            ? null
            : current || editingMarker
              ? null
              : marker
                ? 'pointer'
                : text
                  ? 'text'
                  : 'comment';
        const changed = hover !== nextHover || currentCursor !== (nextCursor ?? '');
        hover = nextHover;
        setCursor(nextCursor);
        // A move inside the same target changes only the cursor's transform, not its labels or markers.
        if (force || changed) paint();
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
            text: position(e.clientX, e.clientY),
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
            const end =
                start.text &&
                (position(e.clientX, e.clientY) ??
                    (nativeOwned ? { node: nativeOwned.focus, offset: nativeOwned.focusOffset } : undefined));
            if (start.text) {
                if (end) drawRange(start.text, end);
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
        const end =
            start.text &&
            (position(e.clientX, e.clientY) ??
                (nativeOwned ? { node: nativeOwned.focus, offset: nativeOwned.focusOffset } : undefined));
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
        } else if (dragged && !start.text) {
            const r = region(start, e);
            if (!positive(r)) {
                paint();
                return;
            }
            const samples = regionSamples([r]);
            if (!samples.length) {
                paint();
                return;
            }
            const rects = [documentRect(r)];
            anchor = {
                kind: 'regions',
                rects,
                samples: [...samples],
                viewport: snapshot(),
                regionEpoch,
                scrollX,
                scrollY,
                corner: { x: start.x + scrollX, y: start.y + scrollY },
            };
            const anchoredRects = anchorRects(anchor);
            if (!anchor.samples.length || !anchoredRects.length) {
                paint();
                return;
            }
            target = { kind: 'regions', rects: anchoredRects };
        } else {
            if (dragged || !safe(start.element)) {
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
        if (anchor.kind === 'element') {
            const r = anchor.element.getBoundingClientRect();
            anchor.pin = {
                x: Math.max(0, Math.min(1, (e.clientX - r.x) / r.width)),
                y: Math.max(0, Math.min(1, (e.clientY - r.y) / r.height)),
            };
        } else {
            anchor.pin = { x: e.clientX + scrollX, y: e.clientY + scrollY };
            if (anchor.kind === 'text' && end) {
                const caret = caretRect(end.node, end.offset);
                if (caret)
                    anchor.pinFocus = {
                        node: end.node,
                        offset: end.offset,
                        dx: e.clientX - caret.x,
                        dy: e.clientY - caret.y,
                    };
            }
        }
        const pin = pinPosition(anchor);
        if (!pin) return;
        const selection = { sequence: ++sequence, viewport: snapshot(), scrollX, scrollY, layoutEpoch, target, pin };
        selections.set(sequence, anchor);
        if (selections.size > 64) selections.delete(selections.keys().next().value!);
        current = { selection, anchor, scrollX, scrollY, pinFromText: !!start.text };
        remember(current);
        pending.selection = selection;
        updateHover(true);
    }
    function stopActivating(e: Event) {
        if (running && !suspended && e.isTrusted && !ownTarget(e)) suppress(e);
    }
    // Space belongs to the comments while they run, held or not: the site neither scrolls nor types with it.
    // Main only watches the key, because Chromium drops the release of a press main handles.
    function keepSpace(e: KeyboardEvent) {
        if (running && e.isTrusted && (e.code === 'Space' || e.key === ' ') && !e.metaKey && !e.ctrlKey && !e.altKey)
            suppress(e);
    }
    function space(held: boolean, point?: AnnotationGuestPoint | null) {
        if (point !== undefined) {
            lastPointer = point ? { x: point.x, y: point.y } : undefined;
            if (point) visualScale = point.visualScale;
        }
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
    function remember(entry: Current) {
        history.set(entry.selection.sequence, entry);
        if (history.size > 64) history.delete(history.keys().next().value!);
    }
    /** Make a changed selection current, as a new committed selection for main to capture. */
    function commitCandidate(candidate: Anchor, id: string | undefined): boolean {
        if (candidate.kind === 'regions') {
            candidate.samples = regionSamples(candidate.rects.map(viewportRect));
            if (!candidate.samples.length) return false;
        }
        const rects = anchorRects(candidate);
        if (!rects.length || (candidate.kind === 'element' && !intersect(rects[0]!))) return false;
        const target: Target =
            candidate.kind === 'element' ? { kind: 'element', rect: rects[0]! } : { kind: 'regions', rects };
        const pin = pinPosition(candidate);
        if (!pin) return false;
        animatedPins.add(candidate);
        const selection = { sequence: ++sequence, viewport: snapshot(), scrollX, scrollY, layoutEpoch, target, pin };
        selections.set(sequence, candidate);
        if (selections.size > 64) selections.delete(selections.keys().next().value!);
        retargetPrevious = { value: current };
        current = { selection, anchor: candidate, scrollX, scrollY, pinFromText: false, id };
        remember(current);
        pending.selection = selection;
        return true;
    }
    /**
     * Drag a handle of the open comment. An element pin rebinds to the element under its tip; a region's pin and
     * its opposite round handle resize the region; a text pin moves only visually. A change returns 'changed'.
     */
    function dragPin(input: AnnotationGuestPointer & { id?: string }): boolean | 'changed' {
        if (!running || suspended) return false;
        if (observer) checkMutations(observer.takeRecords());
        visualScale = input.visualScale ?? 1;
        lastPointer = { x: input.x, y: input.y };
        const size = 24 * visualScale;
        if (input.phase === 'down') {
            pinDrag = undefined;
            const anchor = current?.anchor ?? (input.id ? markerAnchors.get(input.id) : undefined);
            const pin = anchor && pinPosition(anchor);
            const onPin =
                !!pin && input.x >= pin.x && input.x <= pin.x + size && input.y >= pin.y - size && input.y <= pin.y;
            const corner = anchor && regionCorner(anchor);
            const onCorner =
                !onPin &&
                !!corner &&
                Math.hypot(input.x - corner.x, input.y - corner.y) <= Math.max(10, 10 * visualScale);
            if (!anchor || input.button !== 0 || (!onPin && !onCorner)) {
                setCursor(null);
                return false;
            }
            pinDrag = {
                anchor,
                id: current ? current.id : input.id,
                x: input.x,
                y: input.y,
                pinX: pin?.x ?? input.x,
                pinY: pin?.y ?? input.y,
                offsetX: anchor.pinOffset?.x ?? 0,
                offsetY: anchor.pinOffset?.y ?? 0,
            };
            if (anchor.kind === 'regions' && anchor.corner && anchor.pin && corner) {
                pinDrag.handle = onCorner ? 'corner' : 'pin';
                pinDrag.fixed = onCorner ? anchor.pin : anchor.corner;
                pinDrag.start = onCorner ? corner : { x: anchor.pin.x - scrollX, y: anchor.pin.y - scrollY };
            }
            setCursor('grabbing');
            return true;
        }
        const drag = pinDrag;
        if (!drag || drag.anchor.invalid) {
            pinDrag = undefined;
            const anchor = current?.anchor ?? (input.id ? markerAnchors.get(input.id) : undefined);
            const pin = anchor && pinPosition(anchor);
            const corner = anchor && regionCorner(anchor);
            const over =
                (!!pin && input.x >= pin.x && input.x <= pin.x + size && input.y >= pin.y - size && input.y <= pin.y) ||
                (!!corner && Math.hypot(input.x - corner.x, input.y - corner.y) <= Math.max(10, 10 * visualScale));
            setCursor(over ? 'grab' : null);
            if (drag) paint();
            return over;
        }
        const moved = Math.hypot(input.x - drag.x, input.y - drag.y) >= 4;
        if (drag.handle) {
            if (moved || drag.candidate) drag.candidate = resizedRegion(drag, input);
        } else if (drag.anchor.kind === 'element') {
            if (moved || drag.tip) {
                const tip = {
                    x: Math.max(0, Math.min(innerWidth - 1, drag.pinX + input.x - drag.x)),
                    y: Math.max(0, Math.min(innerHeight - 1, drag.pinY + input.y - drag.y)),
                };
                const under = hitAt(tip.x, tip.y);
                drag.tip = tip;
                drag.drop = under && positive(rect(under.getBoundingClientRect())) ? under : undefined;
            }
        } else {
            // Text keeps its selected range: its pin moves only visually.
            const x = Math.max(0, Math.min(innerWidth - size, drag.pinX + input.x - drag.x));
            const y = Math.max(size, Math.min(innerHeight, drag.pinY + input.y - drag.y));
            drag.anchor.pinOffset = { x: drag.offsetX + x - drag.pinX, y: drag.offsetY + y - drag.pinY };
        }
        if (input.phase === 'move') {
            setCursor('grabbing');
            paint();
            return true;
        }
        pinDrag = undefined;
        let changed = false;
        if (drag.candidate) changed = commitCandidate(drag.candidate, drag.id);
        else if (drag.tip && drag.drop) {
            // Re-read the element under the final tip; an invalid drop keeps the original element.
            const tip = drag.tip;
            const element = hitAt(tip.x, tip.y);
            const r = element?.getBoundingClientRect();
            if (element && r && r.width > 0 && r.height > 0)
                changed = commitCandidate(
                    {
                        kind: 'element',
                        element,
                        pin: {
                            x: Math.max(0, Math.min(1, (tip.x - r.x) / r.width)),
                            y: Math.max(0, Math.min(1, (tip.y - r.y) / r.height)),
                        },
                    },
                    drag.id
                );
        }
        setCursor(null);
        paint();
        return changed ? 'changed' : true;
    }
    /** Return to a committed selection (or, for a saved comment, to its stored marker) after a refusal. */
    function select(seq: number | null) {
        pinDrag = undefined;
        retargetPrevious = undefined;
        if (seq === null) current = undefined;
        else {
            const entry = history.get(seq);
            if (entry && !entry.anchor.invalid && anchorRects(entry.anchor).length) current = entry;
        }
        paint();
    }
    function revert() {
        pinDrag = undefined;
        if (retargetPrevious) {
            const previous = retargetPrevious.value;
            if (pending.selection && pending.selection.sequence === current?.selection.sequence)
                delete pending.selection;
            current = previous && !previous.anchor.invalid ? previous : undefined;
        }
        retargetPrevious = undefined;
        paint();
    }

    function pointer(input: AnnotationGuestPointer) {
        if (observer) checkMutations(observer.takeRecords());
        if (!running || !root?.isConnected || !Number.isFinite(input.x) || !Number.isFinite(input.y)) return;
        lastPointer = { x: input.x, y: input.y };
        visualScale = input.visualScale ?? 1;
        if (suspended) return;
        // Track motion directly; only the two glyph parts animate, not this hotspot.
        if (cursorNode) cursorNode.style.transform = `translate(${input.x}px, ${input.y}px) scale(${visualScale})`;
        const hit = () => markerAt(input)?.id;
        if (input.phase === 'down') {
            markerPressed = hit();
            if (markerPressed) return;
        }
        if (input.phase === 'up' && markerPressed) {
            if (markerPressed === hit()) {
                editingMarker = true;
                editingId = markerPressed;
                updateHover(true);
                pending.markerId = markerPressed;
                const marker = markerHits.find(item => item.id === markerPressed)!;
                pending.markerAnchor = marker.pin;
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
            target: null,
            preventDefault() {},
            stopImmediatePropagation() {},
        } as unknown as PointerEvent;
        if (input.phase === 'down') {
            updateHover();
            begin(event);
        } else if (input.phase === 'move') {
            move(event);
            const marker = syncMarkerHover();
            return marker ? { id: marker.id, position: marker.pin } : null;
        } else if (input.phase === 'up') finish(event);
    }
    function reset() {
        pinDrag = undefined;
        if (gesture) clearOwnedSelection();
        suspended = false;
        lastPointer = undefined;
        markerPressed = undefined;
        gesture = undefined;
        preview = [];
        hover = undefined;
        setCursor(null);
        paint();
    }
    function blur() {
        pinDrag = undefined;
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
        updateHover();
    }
    function touchesElement(record: MutationRecord, element: Element): boolean {
        // Invalidate even a remove/reinsert of the same object; it may now name a different target.
        if (
            record.type === 'childList' &&
            [...record.removedNodes].some(node => node === element || node.contains(element))
        )
            return true;
        // Animated descendant styles do not replace the selected element or its content.
        // Live anchor geometry is checked separately before capture and relocation.
        return (
            record.target === element ||
            (element.contains(record.target) && !(record.type === 'attributes' && record.attributeName === 'style'))
        );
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
        if (pinDrag && affected(pinDrag.anchor)) pinDrag = undefined;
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
                history.delete(id);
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
    function start(color?: string) {
        if (running || !document.documentElement) return;
        running = true;
        suspended = false;
        root = document.createElement('div');
        root.style.cssText =
            'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden';
        theme(color ?? accent);
        overlay = root.attachShadow({ mode: 'closed' });
        style = document.createElement('style');
        style.textContent =
            '.outline{box-sizing:border-box;position:absolute;pointer-events:none;border:2px solid var(--annotation-accent);border-radius:2px}.hover{border:1px solid color-mix(in srgb,var(--annotation-accent) 72%,transparent);background:color-mix(in srgb,var(--annotation-accent) 8%,transparent)}.selected{background:color-mix(in srgb,var(--annotation-accent) 8%,transparent)}.selected-element{border-width:2px;background:none}.saved{border-width:1px}.element-label{position:absolute;box-sizing:border-box;pointer-events:none;max-width:min(240px,100%);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border-radius:4px;padding:2px 5px;background:var(--annotation-accent);color:white;font:11px/14px system-ui}button{all:initial;box-sizing:border-box;position:absolute;pointer-events:auto;width:24px;height:24px;border-radius:12px;background:var(--annotation-accent);color:white;border:1px solid white;box-shadow:0 1px 3px #0006;text-align:center;font:bold 13px/24px system-ui;cursor:inherit}button:focus-visible{outline:2px solid white}.annotation-pin{all:initial;box-sizing:border-box;position:absolute;pointer-events:none;background:var(--annotation-accent);border:1.5px solid white;border-radius:50% 50% 50% 3px;box-shadow:0 1px 4px #0005;text-align:center;color:white;font:bold 13px system-ui;z-index:2}button.annotation-pin{pointer-events:auto;cursor:pointer;display:grid;place-items:center;transition:transform 140ms cubic-bezier(.2,0,0,1);transform-origin:50% 50%}button.annotation-pin[data-hovered]{transform:scale(1.1)}.drop{border-width:2px;border-style:dashed;background:color-mix(in srgb,var(--annotation-accent) 8%,transparent)}.region-handle{box-sizing:border-box;position:absolute;pointer-events:none;border-radius:50%;background:var(--annotation-accent);border:1.5px solid white;box-shadow:0 1px 3px #0006;z-index:2}';
        style.textContent +=
            '.annotation-cursor{position:absolute;left:0;top:0;width:0;height:0;z-index:1;pointer-events:none;transform-origin:0 0}' +
            '.annotation-cursor:not([data-kind="comment"]):not([data-kind="text"]){visibility:hidden}' +
            '.bubble,.caret{position:absolute;display:block;pointer-events:none;transition:transform 140ms cubic-bezier(.2,0,0,1),opacity 120ms ease-out}' +
            '.bubble{width:20px;height:20px;background:var(--annotation-accent);border:1.5px solid white;box-sizing:border-box;border-radius:50% 50% 50% 3px;box-shadow:0 1px 3px #0006;transform-origin:0 100%;transform:translate(-1px,-19px)}' +
            '.caret{width:15px;height:23px;left:-7px;top:-11.5px;opacity:0;transform:scale(.6);transform-origin:center;filter:drop-shadow(0 0 1.25px rgba(0,0,0,.32))}' +
            '.annotation-cursor[data-kind="text"] .bubble{transform:translate(5px,-8px) scale(.55)}' +
            '.annotation-cursor[data-kind="text"] .caret{opacity:1;transform:scale(1)}' +
            '.annotation-pin[data-enter]{transform-origin:0 100%;animation:pin-enter 160ms cubic-bezier(.2,0,0,1);--pin-start-scale:.78;z-index:3}' +
            '.annotation-pin[data-enter="text"]{--pin-start-scale:.46}' +
            '@keyframes pin-enter{from{transform:scale(var(--pin-start-scale));opacity:.8}to{transform:scale(1);opacity:1}}' +
            '@media(prefers-reduced-motion:reduce){.bubble,.caret,button.annotation-pin{transition:none}.annotation-pin[data-enter]{animation:none}}';
        cursorNode = document.createElement('div');
        cursorNode.className = 'annotation-cursor';
        const bubble = document.createElement('span');
        bubble.className = 'bubble';
        const caret = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        caret.setAttribute('class', 'caret');
        caret.setAttribute('width', '15');
        caret.setAttribute('height', '23');
        caret.setAttribute('viewBox', '0 0 15 23');
        const caretPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        caretPath.setAttribute(
            'd',
            'M10.5927 3.50493L10.5458 4.50395C9.20988 4.44232 7.95629 5.05654 7.57214 6.26176V16.6348C7.95939 17.8518 9.24715 18.5648 10.5458 18.5049L10.5927 19.504C9.26973 19.5651 7.8468 18.9913 7.05847 17.8418C6.26123 18.9779 4.89446 19.5663 3.54578 19.504L3.59265 18.5049C4.88499 18.5645 6.12492 17.8596 6.57214 16.628V6.2686C6.14387 5.10461 4.88142 4.44451 3.59265 4.50395L3.54578 3.50493C4.847 3.44478 6.24293 3.97346 7.05164 5.07036C7.84611 3.92595 9.28314 3.4444 10.5927 3.50493Z'
        );
        caretPath.setAttribute('fill', 'black');
        caretPath.setAttribute('stroke', 'white');
        caretPath.setAttribute('stroke-width', '2');
        caretPath.setAttribute('paint-order', 'stroke fill');
        caret.append(caretPath);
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
        for (const event of ['keydown', 'keypress', 'keyup'] as const) window.addEventListener(event, keepSpace, true);
        window.addEventListener('blur', blur);
        window.addEventListener('mouseout', mouseOut, true);
        document.addEventListener('mouseleave', leave);
        document.addEventListener('selectionchange', syncOwnedSelection);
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
        pinDrag = undefined;
        if (!running) return;
        running = false;
        evidenceHidden = false;
        window.removeEventListener('pointercancel', reset, true);
        for (const event of ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'dragstart'])
            window.removeEventListener(event, stopActivating, true);
        for (const event of ['keydown', 'keypress', 'keyup'] as const)
            window.removeEventListener(event, keepSpace, true);
        window.removeEventListener('blur', blur);
        window.removeEventListener('mouseout', mouseOut, true);
        document.removeEventListener('mouseleave', leave);
        document.removeEventListener('selectionchange', syncOwnedSelection);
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
        draftPin = undefined;
        savedPins.clear();
        lastPointer = undefined;
        visualScale = 1;
        setCursor(null);
        clearOwnedSelection();
        current = undefined;
        history.clear();
        retargetPrevious = undefined;
        editingId = undefined;
        editingMarker = false;
        gesture = undefined;
        hover = undefined;
        preview = [];
        visible = [];
        pending = {};
    }
    return {
        start,
        theme,
        stop,
        pointer,
        dragPin,
        select,
        revert,
        space,
        position(id) {
            if (observer) checkMutations(observer.takeRecords());
            // The composer follows a changed selection of its comment, not the stored one.
            const anchor =
                pinDrag?.candidate && pinDrag.id === id
                    ? pinDrag.candidate
                    : current?.id === id
                      ? current.anchor
                      : markerAnchors.get(id);
            if (!anchor) return undefined;
            return pinPosition(anchor);
        },
        bind(input) {
            if (observer) checkMutations(observer.takeRecords());
            const anchor = selections.get(input.sequence);
            if (!anchor || !anchorRects(anchor).length) return false;
            markerAnchors.set(input.id, anchor);
            if (markerAnchors.size > 256) markerAnchors.delete(markerAnchors.keys().next().value!);
            if (current?.selection.sequence === input.sequence) current.id = input.id;
            return true;
        },
        editor(id) {
            space(false);
            editingMarker = true;
            editingId = id;
            updateHover(true);
        },
        dismiss(point) {
            lastPointer = point ? { x: point.x, y: point.y } : undefined;
            if (point) visualScale = point.visualScale;
            current = undefined;
            pinDrag = undefined;
            retargetPrevious = undefined;
            editingId = undefined;
            editingMarker = false;
            preview = [];
            clearOwnedSelection();
            updateHover(true);
        },
        async evidence(hidden) {
            evidenceHidden = hidden;
            if (root) root.style.display = hidden || suspended ? 'none' : 'block';
            syncOwnedSelection();
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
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
            updateHover();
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
                current.scrollY !== scrollY ||
                current.selection.layoutEpoch !== layoutEpoch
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
        | 'evidence'
        | 'install'
        | 'poll'
        | 'stop'
        | 'markers'
        | 'verify'
        | 'pointer'
        | 'dragPin'
        | 'select'
        | 'revert'
        | 'space'
        | 'position'
        | 'theme'
        | 'bind'
        | 'editor'
        | 'dismiss',
    data?:
        | AnnotationGuestMarker[]
        | string
        | number
        | (AnnotationGuestPointer & { id?: string })
        | AnnotationGuestPoint
        | { held: boolean; point: AnnotationGuestPoint | null }
        | boolean
        | AnnotationGuestBind
        | null
): string {
    const reference = 'globalThis[' + JSON.stringify(KEY) + ']';
    switch (action) {
        case 'install':
            return `(${reference} ??= (${guestController.toString()})()).start(${JSON.stringify(data)})`;
        case 'stop':
            return `${reference}?.stop()`;
        case 'evidence':
            return `${reference}?.evidence(${JSON.stringify(data)})`;
        case 'poll':
            return `${reference}?.poll()`;
        case 'markers':
            return `${reference}?.markers(${JSON.stringify(data ?? [])})`;
        case 'bind':
            return `${reference}?.bind(${JSON.stringify(data)}) ?? false`;
        case 'editor':
            return `${reference}?.editor(${typeof data === 'string' ? JSON.stringify(data) : ''})`;
        case 'select':
            return `${reference}?.select(${JSON.stringify(data ?? null)})`;
        case 'revert':
            return `${reference}?.revert()`;
        case 'dismiss':
            return `${reference}?.dismiss(${JSON.stringify(data)})`;
        case 'dragPin':
            return `${reference}?.dragPin(${JSON.stringify(data)})`;
        case 'pointer':
            return `${reference}?.pointer(${JSON.stringify(data)})`;
        case 'theme':
            return `${reference}?.theme(${JSON.stringify(data)})`;
        case 'position':
            return `${reference}?.position(${JSON.stringify(data)})`;
        case 'space':
            return !!data && typeof data === 'object' && 'held' in data
                ? `${reference}?.space(${JSON.stringify(data.held)},${JSON.stringify(data.point)})`
                : `${reference}?.space(${JSON.stringify(data)})`;
        case 'verify':
            return `${reference}?.verify(${JSON.stringify(data)}) ?? false`;
    }
}
