/** `214 KB`, `3 KB`, `1.5 MB`: whole numbers from ten up, one decimal below, bytes under a kilobyte. */
export function formatSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }

    const units = ['KB', 'MB', 'GB'];
    const round = (value: number) => (value >= 10 ? Math.round(value) : Math.round(value * 10) / 10);
    let value = bytes / 1024;
    let unit = 0;

    // 1,048,000 bytes is 1023.4 KB, which rounds to 1023 KB; 1,048,500 would show 1024 KB, so it moves up a unit.
    while (round(value) >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }

    return `${round(value)} ${units[unit]}`;
}

/** A path the way a message mentions a file: `@src/a.ts`, and `@"my notes.md"` when it holds whitespace (as the composer writes it). */
const pathMention = (path: string) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

export interface AgentFile {
    /** Present for message attachments; tool-generated files need not have a stored attachment id. */
    id?: string;
    path: string;
    mediaType: string;
    size: number;
    /** A browser comment image must never be silently omitted from a prompt. */
    annotation?: boolean;
}

/**
 * What an agent reads of a message with files: the person's text, then after a blank line a list of the files with where they are.
 * With no text it is the list alone. The path list remains a fallback when an engine also sends images natively; the chat shows files as cards.
 */
export function messageWithFiles(text: string, files: AgentFile[]): string {
    // Resolve only against this message's claimed files, never the global attachment store. An old or
    // forged reference must not silently identify a different file, even if it has the same name.
    const byId = new Map(files.filter(file => file.id).map(file => [file.id, file]));
    let fence = '';
    text = text
        .split('\n')
        .map(line => {
            const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
            if (match) {
                const marker = match[1]!;
                if (!fence && !(marker[0] === '`' && match[2]!.includes('`'))) fence = marker;
                else if (fence && marker[0] === fence[0] && marker.length >= fence.length && !match[2]!.trim())
                    fence = '';
                return line;
            }
            if (fence) return line;
            return line.replace(
                /(?<![`\\])`attachment:([A-Za-z0-9_-]+):((?:Image|Attachment) [1-9]\d*)`(?!`)/g,
                (_, id: string, label: string) => {
                    const file = byId.get(id);
                    return file
                        ? `${label} (attachment path: ${JSON.stringify(file.path)})`
                        : `${label} (attachment unavailable)`;
                }
            );
        })
        .join('\n');
    if (files.length === 0) {
        return text;
    }

    const block = [
        'Attached files:',
        ...files.map(file => `- ${pathMention(file.path)} (${file.mediaType}, ${formatSize(file.size)})`),
    ].join('\n');

    return text ? `${text}\n\n${block}` : block;
}
