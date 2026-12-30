/** Opens an address outside the app. */
export type ExternalLinkOpener = (url: string) => void | Promise<void>;

export interface ExternalLinkOptions {
    /** The window name the browser is asked for. The desktop app reads it to pick the browser. */
    target?: string;
    features?: string;
}

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

let opener: ExternalLinkOpener | undefined;

/** Takes over how links leave the app, where `window.open` cannot: a native shell opens them in the system browser. Returns what gives it back. */
export function registerExternalLinkOpener(next: ExternalLinkOpener): () => void {
    opener = next;
    return () => {
        if (opener === next) opener = undefined;
    };
}

export function hasExternalLinkOpener(): boolean {
    return opener !== undefined;
}

/** Whether the address is one to hand to the system: a web page or a mail address, never a script or a file. */
export function isExternalUrl(url: string): boolean {
    return URL.canParse(url) && EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
}

/** Opens a web page or a mail address outside the app. Any other address is ignored. The options are for `window.open`; a registered opener has no windows. */
export function openExternalUrl(
    url: string,
    { target = '_blank', features = 'noopener,noreferrer' }: ExternalLinkOptions = {}
): void {
    if (!isExternalUrl(url)) return;

    const openWindow = () => void window.open(url, target, features);
    if (!opener) {
        openWindow();
        return;
    }

    try {
        void Promise.resolve(opener(url)).catch(openWindow);
    } catch {
        openWindow();
    }
}
