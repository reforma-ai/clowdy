import { isFilePathLike } from './codeCitation';
import { isSpacedPathCandidate } from './pathCandidate';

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
const LINE_SUFFIX = /:(\d+)(?:-(\d+))?$/;
// A scheme-relative web destination (//host/path) is not an absolute file path.
const ABSOLUTE_PATH = /^(?:\/(?![/\\]|$)|[a-z]:[/\\])/i;
const NON_RELATIVE_PREFIX = /^(?:[/\\]|[a-z][a-z\d+.-]*:)/i;
const CHAT_SCHEME = /^(?:chat|conversation):/i;
const CHAT_URL = /^(?:chat|conversation):(?:\/{0,3})([^/?#\s]+)(?:[/?#].*)?$/i;
const LOCAL_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const UNC_OR_DEVICE_PATH = /^[/\\]{2}/;

/** Extracts a local workspace or temp image path from an `<img>` `src` (relative, absolute, or `file:`), leaving web/data/blob/UNC URLs untouched. */
function parseLocalImagePath(src: string): string | undefined {
    const trimmed = src.trim();
    if (!trimmed || /^(?:data:|blob:|https?:|\/\/|#)/i.test(trimmed)) return undefined;

    if (/^file:/i.test(trimmed)) {
        const parsed = parseFileUrl(trimmed);
        return parsed && !UNC_OR_DEVICE_PATH.test(parsed.path) && LOCAL_IMAGE_EXT.test(parsed.path)
            ? parsed.path
            : undefined;
    }

    const clean = trimmed.split(/[?#]/, 1)[0] ?? '';
    if (!clean || /[\0\r\n]/.test(clean)) return undefined;
    const decoded = decodePath(clean);
    if (!decoded || /[\0\r\n]/.test(decoded) || UNC_OR_DEVICE_PATH.test(decoded) || !LOCAL_IMAGE_EXT.test(decoded))
        return undefined;

    if (ABSOLUTE_PATH.test(decoded)) return decoded;
    if (decoded === '~' || decoded.startsWith('~/')) return decoded;
    if (NON_RELATIVE_PREFIX.test(decoded.trimStart())) return undefined;
    return decoded;
}

function parseChatUrl(href: string): string | undefined {
    const match = CHAT_URL.exec(href);
    if (!match?.[1]) return undefined;
    const chatId = decodePath(match[1])
        .replace(/[\0\r\n]/g, '')
        .trim();
    return chatId || undefined;
}

function decodePath(path: string): string {
    try {
        return decodeURIComponent(path);
    } catch {
        return path;
    }
}

function fileReference(path: string, match: RegExpMatchArray | null): ParsedFileUrl {
    const lines = match ? (match[2] ? `${match[1]}-${match[2]}` : match[1]) : undefined;
    return { path, ...(lines && { lines }) };
}

/** Extracts a filesystem path and optional `#L10` / `#L10-L20` line range from a `file:` URL. */
export function parseFileUrl(href: string): ParsedFileUrl | undefined {
    if (!/^file:/i.test(href)) return undefined;

    const parsed = URL.parse(href);

    if (!parsed || parsed.protocol !== 'file:') return undefined;

    const decoded = decodePath(parsed.pathname);
    const host = parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost' ? `//${parsed.hostname}` : '';
    const rawPath = host ? `${host}${decoded}` : /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    const path = rawPath.replace(/[\r\n]/g, '');

    if (!path || path === '/') return undefined;

    return fileReference(path, LINE_HASH.exec(parsed.hash));
}

function parseFilePath(href: string): ParsedFileUrl | undefined {
    const hashAt = href.indexOf('#');
    const rawPath = hashAt < 0 ? href : href.slice(0, hashAt);
    if (rawPath.includes('?')) return undefined;

    // A document heading still links to the file. Only numeric fragments identify source lines.
    const match = hashAt < 0 ? LINE_SUFFIX.exec(rawPath) : LINE_HASH.exec(href.slice(hashAt));

    const path = decodePath(hashAt < 0 && match ? rawPath.slice(0, match.index) : rawPath);
    if (!path || /[\0\r\n]/.test(path)) return undefined;
    if (ABSOLUTE_PATH.test(href) && ABSOLUTE_PATH.test(path)) return fileReference(path, match);
    if (NON_RELATIVE_PREFIX.test(path.trimStart())) return undefined;
    // A line citation also identifies extensionless files such as LICENSE or deploy/Dockerfile.
    const pathToCheck = match && /[/\\]/.test(path) ? `./${path}` : path;
    if (!isFilePathLike(pathToCheck) && !isSpacedPathCandidate(path)) return undefined;

    return fileReference(path, match);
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

            if (typeof href === 'string') {
                if (CHAT_SCHEME.test(href)) {
                    const chatId = parseChatUrl(href);
                    if (chatId) {
                        next.push({
                            type: 'element',
                            tagName: 'code',
                            properties: { dataChatLink: chatId },
                            children:
                                element.children.length > 0 ? element.children : [{ type: 'text', value: chatId }],
                        });
                    } else {
                        next.push(...element.children);
                    }
                    continue;
                }

                const isFileUrl = /^file:/i.test(href);
                const parsed = isFileUrl ? parseFileUrl(href) : parseFilePath(href);

                if (parsed) {
                    next.push({
                        type: 'element',
                        tagName: 'code',
                        properties: {
                            dataFileLink: isFileUrl || ABSOLUTE_PATH.test(href) ? 'true' : 'relative',
                            ...(parsed.lines && { dataLines: parsed.lines }),
                        },
                        children: [{ type: 'text', value: parsed.path }],
                    });
                    continue;
                }

                if (isFileUrl) {
                    next.push(...element.children);
                    continue;
                }
            }
        }

        if (child.type === 'element' && (child as HastElement).tagName === 'img') {
            const element = child as HastElement;
            const src = element.properties?.src;
            if (typeof src === 'string') {
                const localPath = parseLocalImagePath(src);
                if (localPath) {
                    const alt = element.properties?.alt;
                    const width = element.properties?.width;
                    const height = element.properties?.height;
                    next.push({
                        type: 'element',
                        tagName: 'span',
                        properties: {
                            dataImagePath: localPath,
                            ...(typeof alt === 'string' && alt !== '' && { dataImageAlt: alt }),
                            ...((typeof width === 'string' || typeof width === 'number') && {
                                dataImageWidth: String(width),
                            }),
                            ...((typeof height === 'string' || typeof height === 'number') && {
                                dataImageHeight: String(height),
                            }),
                        },
                        children: [],
                    });
                    continue;
                }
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
 * Normalize Markdown file paths, `file:` URLs, and `chat:`/`conversation:` URLs into chips
 * before rehype-sanitize and rehype-harden apply the web link policy.
 */
export function rehypeNormalizeFileLinks() {
    return (tree: HastParent) => {
        if (Array.isArray(tree.children)) {
            normalizeChildren(tree);
        }
    };
}
