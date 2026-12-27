import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PREFIX = 'data:image/png;base64,';
const KEEP = 50;

/**
 * Space pictures for the Live Activity widget. It runs in a sandbox and its state is limited to 4 KB, so it reads them
 * from this folder, which `build/entitlements.mac.appex.plist` lets it do.
 */
export class IslandIcons {
    readonly #written = new Map<string, string>();

    constructor(private readonly directory: () => string) {}

    /** Where the widget finds the picture, or nothing when it cannot be kept: the widget then draws the initial. */
    pathOf(dataUrl: string | undefined): string | undefined {
        if (!dataUrl?.startsWith(PREFIX)) return;
        const known = this.#written.get(dataUrl);
        if (known) return known;
        try {
            const directory = this.directory();
            if (this.#written.size === 0) {
                // Pictures of earlier runs. A running activity gets its state again right after this.
                rmSync(directory, { recursive: true, force: true });
                mkdirSync(directory, { recursive: true });
            } else if (readdirSync(directory).length >= KEEP) return;
            const file = path.join(directory, `${createHash('sha256').update(dataUrl).digest('hex').slice(0, 16)}.png`);
            writeFileSync(file, Buffer.from(dataUrl.slice(PREFIX.length), 'base64'));
            this.#written.set(dataUrl, file);
            return file;
        } catch (error) {
            console.warn('Could not keep a space picture for the Dynamic Island:', error);
        }
    }
}
