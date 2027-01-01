/** The colours an HTML preview can name (the `preview` field of `ask_user` lists them for the agent), each with the token it stands for. */
export const PREVIEW_COLORS = [
    ['--text', '--color-secondary-muted-content'],
    ['--muted', '--color-secondary-muted-text'],
    ['--border', '--color-secondary-muted-border'],
    ['--surface', '--color-surface-float'],
    ['--fill', '--color-secondary-muted-light'],
    ['--accent', '--color-primary'],
    ['--accent-text', '--color-primary-content'],
] as const;

const FENCED = /^\s*(`{3,})(?:text|txt|ascii|plaintext)?[ \t]*\n([\s\S]*?)\n[ \t]*\1\s*$/i;
/** Box drawing and block characters, or columns set with runs of spaces: text that Markdown would fold into a paragraph. */
const DRAWN = /[\u2500-\u259f]|\S {3,}\S/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)$/;
const INTERACTIVE_WIDGET =
    /\bDIL\.useState\b|\b(?:onClick|onChange|onSelect)\s*=|<(?:NodeGraph|popover|carousel|button|pressable|input|slider|checkbox|radio-group|segmented-control)\b/;

/** The drawing of a preview that is one: a single fenced block without a language, or ASCII art sent without its fence. */
export function asciiPreview(preview: string): string | undefined {
    const fenced = preview.match(FENCED);
    if (fenced && !fenced[2].includes(fenced[1])) return fenced[2];
    if (!preview.includes('```') && !preview.includes('~~~') && DRAWN.test(preview))
        return preview.replace(/^\s*\n|\s+$/g, '');
    return undefined;
}

/** Extracts top-level `clowdy-ui` fence bodies, ignoring nested example fences inside outer code blocks. */
function extractWidgetSources(preview: string): string[] {
    const widgets: string[] = [];
    let fence: { char: string; length: number; isWidget: boolean; lines: string[] } | undefined;

    for (const line of preview.split(/\r?\n/)) {
        if (fence) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
            if (close?.[0] === fence.char && close.length >= fence.length) {
                if (fence.isWidget) widgets.push(fence.lines.join('\n'));
                fence = undefined;
            } else if (fence.isWidget) {
                fence.lines.push(line);
            }
            continue;
        }

        const opening = FENCE_OPEN.exec(line);
        if (!opening) continue;
        const marker = opening[1]!;
        const info = opening[2]!;
        if (marker[0] === '`' && info.includes('`')) continue;
        const language = info.trim().split(/\s+/)[0]?.toLowerCase();
        fence = { char: marker[0]!, length: marker.length, isWidget: language === 'clowdy-ui', lines: [] };
    }

    if (fence?.isWidget) widgets.push(fence.lines.join('\n'));
    return widgets;
}

/** Whether a Markdown preview contains a top-level `clowdy-ui` (OpenDIL) widget fence. */
export function hasWidgetPreview(preview: string): boolean {
    return extractWidgetSources(preview).length > 0;
}

/** Whether a `clowdy-ui` widget preview uses state, handlers, or interactive controls worth running in the full dialog. */
export function isInteractiveWidget(preview: string): boolean {
    return extractWidgetSources(preview).some(source => INTERACTIVE_WIDGET.test(source));
}

/** What `100vh` means in the small picture of a preview, whose frame is as tall as its content. */
export const THUMBNAIL_VIEWPORT = 360;

/**
 * Elements that load something, or hold a page of their own. The frame's policy does not cover the hints of a `<link>` (`preconnect`, `dns-prefetch`), and an animation
 * can give a link back the address taken from it.
 */
const LOADERS = 'link, meta, base, iframe, frame, object, embed, math, animate, set';

/** An agent's HTML without what could reach the network by itself. A stored preview may come from a daemon that did not check it, so this does not rely on the tool. */
function cleanHtml(html: string, viewport: number, live: boolean): string {
    let clean = html;

    // Text made from a cleaned tree can be read back as another tree, so it is clean only once a reading finds nothing to remove.
    for (let round = 0; round < 5; round++) {
        // Without the tag a style or script that comes first would land in the head.
        const { body } = new DOMParser().parseFromString(`<body>${clean}`, 'text/html');
        const loaders = body.querySelectorAll(live ? LOADERS : `${LOADERS}, script, template`);

        for (const element of loaders) element.remove();
        // A link leads nowhere outside the mockup, and a browser may look up the host of one it only shows.
        for (const link of body.querySelectorAll('a, area')) {
            for (const name of ['href', 'xlink:href']) {
                if (!link.getAttribute(name)?.startsWith('#')) link.removeAttribute(name);
            }
        }
        for (const sheet of body.querySelectorAll('style')) {
            sheet.textContent = fixedViewport(sheet.textContent ?? '', viewport);
        }
        for (const element of body.querySelectorAll('[style]')) {
            element.setAttribute('style', fixedViewport(element.getAttribute('style') ?? '', viewport));
        }

        clean = body.innerHTML;
        if (loaders.length === 0) return clean;
    }

    return '';
}

/** The frame is as tall as its content, so a height taken from the frame would grow with it: it is taken from `viewport` instead. */
function fixedViewport(css: string, viewport: number): string {
    return css.replace(
        /(?<![\d.])(\d+(?:\.\d+)?|\.\d+)[dls]?vh\b/gi,
        (_, share) => `${(Number(share) * viewport) / 100}px`
    );
}

/** Whether a preview has classes, which are Tailwind's (`previewTailwind.ts`), in its tags or set by its script. */
export function hasClasses(html: string): boolean {
    return /<[^>]*\sclass\s*=|\bclass(?:Name|List)\b/i.test(html);
}

export interface PreviewPage {
    colors: readonly (readonly [string, string])[];
    dark: boolean;
    /** The rules of the classes in the HTML. */
    css?: string;
    viewport: number;
    /** The scripts of the mockup run, in the page of `@clowdy/protocol/previewFrame`; else there are none. */
    live?: boolean;
}

/** The lowest edge of what is seen of an element: its own, or that of a descendant it does not clip. Positioned elements take no room in the body, so they count too. */
export function lowestEdge(element: Element): number {
    const own = element.getBoundingClientRect().bottom;
    const view = element.ownerDocument.defaultView;
    if (element !== element.ownerDocument.body && view?.getComputedStyle(element).overflowY !== 'visible') return own;

    return Math.max(own, ...[...element.children].map(lowestEdge));
}

/** Downward touch gesture forwarded from a live mockup inside a compact drawer. */
export interface PreviewPullMessage {
    phase: 'start' | 'move' | 'end' | 'cancel';
    distance?: number;
    velocity?: number;
}

/** What a live mockup tells the window around it. The mockup's own script can say the same, so neither is trusted with more than it does. */
export interface LiveMessage {
    /** Grows with the content; it never shrinks, so the dialog or message does not jump. */
    previewHeight?: number;
    /** Natural horizontal width of the content, so a scaled thumbnail fits it without cross-origin reads. */
    previewWidth?: number;
    previewKey?: string;
    previewPull?: PreviewPullMessage;
}

/** The keys that stay the dialog's while the focus is in the mockup. */
export const DIALOG_KEYS = ['Escape', 'ArrowLeft', 'ArrowRight'];

/** The window cannot look into a live mockup, so the page measures itself. */
const REPORTER = `<script>(() => {
const lowestEdge = ${lowestEdge};
let height = 0;
let width = -1;
const measure = () => {
    const nextHeight = Math.ceil(lowestEdge(document.body));
    const root = document.documentElement;
    const nextWidth = root.scrollWidth > root.clientWidth ? Math.ceil(root.scrollWidth) : 0;
    if (nextHeight > height || nextWidth !== width) {
        height = Math.max(height, nextHeight);
        width = nextWidth;
        parent.postMessage({ previewHeight: height, previewWidth: width }, '*');
    }
};
addEventListener('DOMContentLoaded', () => requestAnimationFrame(measure));
addEventListener('load', () => {
    measure();
    new ResizeObserver(measure).observe(document.body);
    // A dialog that lies over the content takes no room in the body.
    new MutationObserver(measure).observe(document.body, { subtree: true, childList: true, attributes: true });
    addEventListener('resize', measure);
});
// The policy stops a form from being sent, and the frame would show that as an error in place of the mockup.
addEventListener('submit', event => event.preventDefault());
addEventListener('keydown', event => {
    if (event.defaultPrevented || !${JSON.stringify(DIALOG_KEYS)}.includes(event.key)) return;
    if (event.key !== 'Escape' && event.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    parent.postMessage({ previewKey: event.key }, '*');
});
let drawerPull = false;
addEventListener('message', event => {
    if (event.source !== parent || !event.data || typeof event.data !== 'object') return;
    if (typeof event.data.previewDrawerPull === 'boolean') drawerPull = event.data.previewDrawerPull;
});
const isScrolled = target => {
    for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
        if (node.scrollTop > 1) return true;
    }
    return (document.scrollingElement?.scrollTop ?? 0) > 1;
};
const isBlocked = target => {
    for (let node = target instanceof Element ? target : null; node; node = node.parentElement) {
        if (node.matches('[role="slider"], [role="separator"], input[type="range"], [data-drawer-swipe-ignore]')) return true;
        if (getComputedStyle(node).touchAction === 'none') return true;
    }
    return false;
};
let pullStart = null;
let pulling = false;
let pullOriginY = 0;
let pullDistance = 0;
let pullSamples = [];
let unbindPullTarget = null;
const clearPull = () => {
    unbindPullTarget?.();
    unbindPullTarget = null;
    pullStart = null;
    pulling = false;
    pullDistance = 0;
    pullSamples = [];
};
const cancelPull = () => {
    const active = pulling;
    clearPull();
    if (active) parent.postMessage({ previewPull: { phase: 'cancel' } }, '*');
};
const pointOf = (touch, useScreen) => ({
    x: useScreen ? touch.screenX : touch.clientX,
    y: useScreen ? touch.screenY : touch.clientY,
});
const velocityOf = timeStamp => {
    const recent = pullSamples.filter(sample => timeStamp - sample.t <= 100);
    if (recent.length < 2) return 0;
    const last = recent[recent.length - 1];
    if (timeStamp - last.t > 50) return 0;
    let first = recent[recent.length - 2];
    let direction = Math.sign(last.y - first.y);
    for (let i = recent.length - 2; i > 0; i--) {
        const stepDir = Math.sign(recent[i].y - recent[i - 1].y);
        if (direction === 0) direction = stepDir;
        else if (stepDir !== 0 && stepDir !== direction) break;
        first = recent[i - 1];
    }
    const span = last.t - first.t;
    return span >= 4 ? (last.y - first.y) / span : 0;
};
const onPullEnd = event => {
    if (!pulling) return clearPull();
    const distance = pullDistance;
    const velocity = velocityOf(event.timeStamp);
    clearPull();
    parent.postMessage({ previewPull: { phase: 'end', distance, velocity } }, '*');
};
const onPullMove = event => {
    if (!pullStart) return;
    if (event.touches.length !== 1) return cancelPull();
    if (!pulling && (event.defaultPrevented || event.timeStamp - pullStart.t > 400)) {
        clearPull();
        return;
    }
    const pt = pointOf(event.touches[0], pullStart.useScreen);
    if (!pulling) {
        const dx = pt.x - pullStart.x;
        const dy = pt.y - pullStart.y;
        if (Math.hypot(dx, dy) < 8) return;
        if (dy <= 0 || dy <= Math.abs(dx) * 1.2 || !drawerPull || isScrolled(pullStart.target)) {
            clearPull();
            return;
        }
        pulling = true;
        pullOriginY = pt.y;
        pullDistance = 0;
        pullSamples = [{ t: event.timeStamp, y: 0 }];
        pullStart.target?.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerType: 'touch' }));
        parent.postMessage({ previewPull: { phase: 'start' } }, '*');
    }
    if (event.cancelable) event.preventDefault();
    pullDistance = Math.max(0, pt.y - pullOriginY);
    pullSamples.push({ t: event.timeStamp, y: pullDistance });
    while (pullSamples.length > 2 && event.timeStamp - pullSamples[0].t > 100) pullSamples.shift();
    parent.postMessage({ previewPull: { phase: 'move', distance: pullDistance } }, '*');
};
addEventListener('touchstart', event => {
    if (pullStart || pulling) cancelPull();
    if (!drawerPull || event.touches.length !== 1 || (visualViewport?.scale ?? 1) > 1.01) return;
    if (isBlocked(event.target) || isScrolled(event.target)) return;
    const touch = event.touches[0];
    const useScreen = touch.screenY !== 0;
    const pt = pointOf(touch, useScreen);
    const target = event.target;
    pullStart = { x: pt.x, y: pt.y, t: event.timeStamp, useScreen, target };
    if (target instanceof Node) {
        const onDetachedMove = moveEvent => {
            if (!document.contains(target)) onPullMove(moveEvent);
        };
        target.addEventListener('touchmove', onDetachedMove, { passive: false });
        target.addEventListener('touchend', onPullEnd);
        target.addEventListener('touchcancel', cancelPull);
        unbindPullTarget = () => {
            target.removeEventListener('touchmove', onDetachedMove);
            target.removeEventListener('touchend', onPullEnd);
            target.removeEventListener('touchcancel', cancelPull);
        };
    }
}, { capture: true, passive: true });
addEventListener('touchmove', onPullMove, { passive: false });
addEventListener('touchend', onPullEnd);
addEventListener('touchcancel', cancelPull);
addEventListener('contextmenu', cancelPull, true);
})()</script>`;

/** The page of the frame an HTML preview is drawn in: the app's colours, the rules of its classes, and a policy that loads nothing. */
export function htmlPreviewPage(html: string, { colors, dark, css = '', viewport, live = false }: PreviewPage): string {
    const variables = colors.map(([name, value]) => `${name}:${value}`).join(';');
    // A class can carry any text (`content-['…']`), and none of it may end the style element.
    // Only a line with a declaration has a height: the name of a class such as `h-[50vh]` stays as the HTML has it.
    const rules = css.replace(/^.*;$/gm, line => fixedViewport(line, viewport)).replaceAll('</', '<\\/');

    return [
        `<!doctype html><html class="${dark ? 'dark' : ''}"><head><meta charset="utf-8">`,
        '<meta http-equiv="x-dns-prefetch-control" content="off">',
        // The page a live mockup is written into came with a policy of its own.
        live
            ? REPORTER
            : `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`,
        `<style>${rules}</style>`,
        `<style>:root{color-scheme:${dark ? 'dark' : 'light'};${variables}}`,
        '*{box-sizing:border-box;font-variant-numeric:normal}',
        // The place of an icon that could not be had keeps its room.
        '[data-lucide]:empty{display:inline-block;width:24px;height:24px;border-radius:6px;background:var(--fill)}',
        'body{display:flow-root;margin:0;color:var(--text);font:14px/1.4 system-ui,sans-serif}</style></head>',
        `<body>${cleanHtml(html, viewport, live)}</body></html>`,
    ].join('');
}
