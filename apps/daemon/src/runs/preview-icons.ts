/**
 * The icons of an HTML preview (`ask_user`): `<i data-lucide="search"></i>`, as Lucide's own library writes them, becomes the drawing itself, so the app that shows the preview
 * needs neither the icons nor the network. The app carries no Lucide: an icon is taken from the published package when a preview first names it, and kept while the daemon runs.
 * One file per icon, because only the files have the names Lucide has since changed (`home`, `edit`), which are the ones agents know best.
 */
const SOURCE = 'https://cdn.jsdelivr.net/npm/lucide-static@1.96.0/icons';
/** How long a question waits for its icons, and for how long none are asked for after the source could not be reached. */
const TIMEOUT_MS = 2000;
const RETRY_AFTER_MS = 5 * 60_000;
const FILE_LIMIT = 16_000;
/** A preview that names more is a mistake, and its other places stay empty. */
const ICON_LIMIT = 100;

const ATTRIBUTES = `(?:[^>"']|"[^"]*"|'[^']*')*`;
const PLACE = new RegExp(`<(i|span|svg|div)(\\s${ATTRIBUTES})>\\s*</\\1\\s*>`, 'gi');
const NAME = /\sdata-lucide\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const SHAPE = /<(path|rect|circle|ellipse|line|polyline|polygon)\s([^<>]*?)\/?>/g;
const SHAPE_ATTRIBUTE = /\b(d|x|y|x1|x2|y1|y2|cx|cy|r|rx|ry|width|height|points|fill)="([\w\s.,#-]*)"/g;

const DEFAULTS =
    'width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

type Fetch = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

/** The drawings by name; `undefined` for a name Lucide does not have. */
const drawings = new Map<string, string | undefined>();
let retryAt = 0;

/** Only shapes and their numbers are taken from the file, whatever it holds. */
function drawingOf(file: string): string {
    return [...file.matchAll(SHAPE)]
        .map(([, tag, attributes]) => {
            const kept = [...attributes!.matchAll(SHAPE_ATTRIBUTE)].map(([attribute]) => attribute);
            return `<${tag} ${kept.join(' ')}/>`;
        })
        .join('');
}

async function load(name: string, fetcher: Fetch, signal: AbortSignal): Promise<void> {
    const response = await fetcher(`${SOURCE}/${name}.svg`, { signal });

    if (response.status === 404) {
        drawings.set(name, undefined);
        return;
    }
    if (!response.ok) return;
    const file = await response.text();
    if (file.length <= FILE_LIMIT) drawings.set(name, drawingOf(file) || undefined);
}

function iconName(attributes: string): string | undefined {
    const match = attributes.match(NAME);
    const name = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim().toLowerCase();

    return name && /^[a-z0-9-]{1,60}$/.test(name) ? name : undefined;
}

/** The previews with their icons drawn. An icon that is unknown, or cannot be had in time, leaves its place as it was, and the app keeps the room for it. */
export async function withIcons(previews: readonly string[], fetcher: Fetch = fetch): Promise<string[]> {
    const names = new Set<string>();

    for (const preview of previews) {
        for (const [, , attributes] of preview.matchAll(PLACE)) {
            const name = iconName(attributes!);
            if (name) names.add(name);
        }
    }

    const missing = [...names].slice(0, ICON_LIMIT).filter(name => !drawings.has(name));
    if (missing.length > 0 && Date.now() >= retryAt) {
        const signal = AbortSignal.timeout(TIMEOUT_MS);
        const loads = await Promise.allSettled(missing.map(name => load(name, fetcher, signal)));
        if (loads.some(({ status }) => status === 'rejected')) retryAt = Date.now() + RETRY_AFTER_MS;
    }

    return previews.map(preview =>
        preview.replace(PLACE, (place, _tag, attributes: string) => {
            const drawing = drawings.get(iconName(attributes) ?? '');
            if (!drawing) return place;
            // The place may be inside a string of the mockup's script, so the drawing has the quotes the place had.
            const quote = attributes.match(NAME)?.[2] === undefined ? '"' : "'";
            // The first of two attributes with one name counts, so the size and stroke the agent wrote win over the defaults.
            const rest = `${DEFAULTS}>${drawing}</svg>`.replaceAll('"', quote);
            return `<svg${attributes.replace(NAME, '')} ${rest}`;
        })
    );
}
