/**
 * Check if element is scrollable
 */
export function isScrollable(el: Element): boolean {
    if (!(el instanceof HTMLElement)) {
        return false;
    }

    const style = getComputedStyle(el);

    const canOverflowY = /(auto|scroll|overlay)/.test(style.overflowY);
    const canOverflowX = /(auto|scroll|overlay)/.test(style.overflowX);

    const hasRoomY = el.scrollHeight > el.clientHeight;
    const hasRoomX = el.scrollWidth > el.clientWidth;

    return (canOverflowY && hasRoomY) || (canOverflowX && hasRoomX);
}

/**
 * Finds the nearest scrollable element
 *
 * @param node - Element to start searching from
 * @returns Scrollable element
 */
export function scrollParent(node: Element | null): Element {
    if (!node) {
        return document.scrollingElement ?? document.documentElement;
    }

    const doc = node.ownerDocument ?? document;
    const rootEl = doc.documentElement;

    let el: Element | null = node;

    while (el && el !== rootEl) {
        if (isScrollable(el)) {
            return el;
        }

        const parentElement = el.parentElement as HTMLElement;

        if (parentElement) {
            el = parentElement;
        }
        // Maybe shadow root?
        else {
            const root = el.getRootNode?.();

            el = root instanceof ShadowRoot ? root.host : null;
        }
    }

    return doc.scrollingElement ?? rootEl;
}

/**
 * Whether a prop name is a typical DOM / host-element attribute (vs custom or library-only props).
 * Use when splitting spread props between a wrapper element and an inner component.
 *
 * Matches `aria-*`, `data-*`, React event handlers (`on` + uppercase), `ref`, and common global HTML attributes.
 * Does not include `className`, `children`, or `style` — decide those at the call site.
 */
export function isHtmlProp(key: string): boolean {
    if (key.startsWith('aria-') || key.startsWith('data-')) {
        return true;
    }

    if (/^on[A-Z]/.test(key)) {
        return true;
    }

    switch (key) {
        case 'ref':
        case 'id':
        case 'role':
        case 'tabIndex':
        case 'title':
        case 'hidden':
        case 'lang':
        case 'dir':
        case 'accessKey':
        case 'draggable':
        case 'inert':
        case 'nonce':
        case 'slot':
        case 'spellCheck':
        case 'autoFocus':
        case 'translate':
        case 'popover':
        case 'exportparts':
        case 'part':
        case 'suppressHydrationWarning':
        case 'suppressContentEditableWarning':
        case 'contentEditable':
        case 'inputMode':
        case 'is':
            return true;

        default:
            return false;
    }
}
