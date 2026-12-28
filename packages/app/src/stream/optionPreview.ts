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

/** The drawing of a preview that is one: a single fenced block without a language, or ASCII art sent without its fence. */
export function asciiPreview(preview: string): string | undefined {
    const fenced = preview.match(FENCED);
    if (fenced && !fenced[2].includes(fenced[1])) return fenced[2];
    if (!preview.includes('```') && DRAWN.test(preview)) return preview.replace(/^\s*\n|\s+$/g, '');
    return undefined;
}

/** The height a preview's frame is measured at, which is also what `100vh` in it means. */
export const PREVIEW_VIEWPORT = 360;

/** Elements that load something, or hold a page of their own. The frame's policy does not cover the hints of a `<link>` (`preconnect`, `dns-prefetch`). */
const LOADERS = 'link, meta, base, script, style, iframe, frame, object, embed, template, math';

/** An agent's HTML without what could reach the network by itself. A stored preview may come from a daemon that did not check it, so this does not rely on the tool. */
function inertHtml(html: string): string {
    let clean = html;

    // Text made from a cleaned tree can be read back as another tree, so it is clean only once a reading finds nothing to remove.
    for (let round = 0; round < 5; round++) {
        const { body } = new DOMParser().parseFromString(clean, 'text/html');
        const loaders = body.querySelectorAll(LOADERS);

        for (const element of loaders) element.remove();
        // Nothing in the frame can be pressed, and a browser may look up the host of a link it only shows.
        for (const link of body.querySelectorAll('a, area')) link.removeAttribute('href');
        // The frame is as tall as its content, so a height taken from the frame would grow with it.
        for (const element of body.querySelectorAll('[style]')) {
            element.setAttribute('style', fixedViewport(element.getAttribute('style') ?? ''));
        }

        clean = body.innerHTML;
        if (loaders.length === 0) return clean;
    }

    return '';
}

function fixedViewport(style: string): string {
    return style.replace(/(\d*\.?\d+)[dls]?vh\b/gi, (_, share) => `${(Number(share) * PREVIEW_VIEWPORT) / 100}px`);
}

/** The page of the frame an HTML preview is drawn in: the app's colours, and a policy that loads nothing. */
export function htmlPreviewPage(html: string, colors: readonly (readonly [string, string])[], dark: boolean): string {
    const variables = colors.map(([name, value]) => `${name}:${value}`).join(';');

    return [
        '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="x-dns-prefetch-control" content="off">',
        `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`,
        `<style>:root{color-scheme:${dark ? 'dark' : 'light'};${variables}}`,
        '*{box-sizing:border-box}',
        'body{display:flow-root;margin:0;color:var(--text);font:14px/1.4 system-ui,sans-serif}</style></head>',
        `<body>${inertHtml(html)}</body></html>`,
    ].join('');
}
