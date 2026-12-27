import type { HostedBrowserReply, HostedBrowserRequest } from '@clowdy/protocol';
import type { HostedBrowserPointer, HostedBrowserWheel } from '@clowdy/protocol/hostedBrowserStream';

type Sessionless<T> = T extends unknown ? Omit<T, 'sessionId'> : never;
type Request<Action extends HostedBrowserRequest['action']> = Sessionless<
    Extract<HostedBrowserRequest, { action: Action }>
>;

/** What the toolbar does to the page. */
export type HostedPageCommand = Request<'open' | 'back' | 'forward' | 'reload' | 'viewport'>;
/** The only input of a device that has no stream. */
export type HostedClick = Request<'click' | 'scroll'>;
export type HostedPointerInput = Sessionless<HostedBrowserPointer> | Sessionless<HostedBrowserWheel>;
export type HostedKeyboardInput = { action: 'type'; text: string } | { action: 'key'; key: string };

/** What the panel shows around the picture. It changes far less often than the picture, which never reaches React. */
export interface HostedPageInfo {
    url: string;
    favicon?: string;
    controls?: NonNullable<HostedBrowserReply['frame']>['controls'];
}

export interface HostedViewerEvents {
    onPage(page: HostedPageInfo): void;
    /** The device finished a toolbar command. */
    onSettled(): void;
    onError(error: unknown): void;
    /** Input the user meant for the page as it was must not reach the one that replaced it. */
    onDisarm?(): void;
    /** The device does not know a toolbar command. */
    onToolbarUnavailable?(): void;
}

/** One view of a page that a browser on another device renders. */
export interface HostedViewer {
    /** The element to paint into, while there is one. */
    surface(image: HTMLImageElement | null): void;
    command(command: HostedPageCommand): void;
    click?(click: HostedClick): void;
    /** False when the page cannot take it now. */
    pointer?(input: HostedPointerInput): boolean;
    keyboard?(input: HostedKeyboardInput): boolean;
    resize?(size: { width: number; height: number }): void;
    /** Leaves the page open on the device for a while, so the panel can come back to it. */
    detach(): void;
    close(): void;
}

/** Whether the panel would show the same thing around the picture. */
export function samePage(a: HostedPageInfo | undefined, b: HostedPageInfo): boolean {
    return (
        !!a &&
        a.url === b.url &&
        a.favicon === b.favicon &&
        (a.controls === b.controls || JSON.stringify(a.controls) === JSON.stringify(b.controls))
    );
}
