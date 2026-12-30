export type ClipboardWriter = (text: string) => Promise<void>;

let writer: ClipboardWriter | undefined;

/** Writes to the clipboard of a native shell before the browser's own. Returns what takes it away. */
export function registerClipboardWriter(next: ClipboardWriter): () => void {
    writer = next;
    return () => {
        if (writer === next) writer = undefined;
    };
}

/** Copies the text. Rejects when neither the native clipboard nor the browser's took it. */
export async function writeClipboardText(text: string): Promise<void> {
    if (writer) {
        try {
            await writer(text);
            return;
        } catch {
            // The browser's clipboard may still take it.
        }
    }
    await navigator.clipboard.writeText(text);
}
