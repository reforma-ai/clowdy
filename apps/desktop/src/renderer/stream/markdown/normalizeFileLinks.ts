interface HastText {
    type: 'text';
    value: string;
}

interface HastElement {
    type: 'element';
    tagName: string;
    properties?: Record<string, unknown>;
    children: HastNode[];
}

interface HastParent {
    children: HastNode[];
}

type HastNode = HastElement | HastText | { type: string; children?: HastNode[] };

export interface ParsedFileUrl {
    path: string;
    lines?: string;
}

const LINE_HASH = /^#L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;

/** Extracts a filesystem path and optional `#L10` / `#L10-L20` line range from a `file:` URL. */
export function parseFileUrl(href: string): ParsedFileUrl | undefined {
    if (!/^file:/i.test(href)) return undefined;

    const parsed = URL.parse(href);

    if (!parsed || parsed.protocol !== 'file:') return undefined;

    let decoded: string;

    try {
        decoded = decodeURIComponent(parsed.pathname);
    } catch {
        decoded = parsed.pathname;
    }

    const host = parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost' ? `//${parsed.hostname}` : '';
    const rawPath = host ? `${host}${decoded}` : /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    const path = rawPath.replace(/[\r\n]/g, '');

    if (!path || path === '/') return undefined;

    const match = LINE_HASH.exec(parsed.hash);
    const lines = match ? (match[2] ? `${match[1]}-${match[2]}` : match[1]) : undefined;

    return { path, ...(lines && { lines }) };
}

function isParent(node: HastNode): node is HastNode & HastParent {
    return 'children' in node && Array.isArray(node.children);
}

function normalizeChildren(parent: HastParent): void {
    const next: HastNode[] = [];

    for (const child of parent.children) {
        if (child.type === 'element' && (child as HastElement).tagName === 'a') {
            const element = child as HastElement;
            const href = element.properties?.href;

            if (typeof href === 'string' && /^file:/i.test(href)) {
                const parsed = parseFileUrl(href);

                if (parsed) {
                    next.push({
                        type: 'element',
                        tagName: 'code',
                        properties: {
                            dataFileLink: 'true',
                            ...(parsed.lines && { dataLines: parsed.lines }),
                        },
                        children: [{ type: 'text', value: parsed.path }],
                    });
                } else {
                    next.push(...element.children);
                }

                continue;
            }
        }

        if (isParent(child)) {
            normalizeChildren(child);
        }

        next.push(child);
    }

    parent.children = next;
}

/**
 * Rehype plugin run before `rehype-sanitize` and `rehype-harden` so `file://` Markdown links
 * normalize to inline file-chip code nodes instead of being stripped and labeled `[blocked]`.
 */
export function rehypeNormalizeFileLinks() {
    return (tree: HastParent) => {
        if (Array.isArray(tree.children)) {
            normalizeChildren(tree);
        }
    };
}
