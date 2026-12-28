import { z } from 'zod';

import {
    hostedBrowserAutoSizeSchema,
    hostedBrowserSessionIdSchema,
    hostedBrowserViewportSchema,
} from './hostedBrowser';

/**
 * The tabs of the desktop app's own browser, for a viewer on another device.
 *
 * The app's main process opens `DESKTOP_TABS_PATH` on the daemon of its computer and serves its tabs there: the list, and
 * for an attached tab the DevTools commands in `DESKTOP_TAB_METHODS`. The daemon turns an attached tab into the same
 * stream as a browser it runs itself. The app keeps what only it can decide: which tabs may be seen, the size of a tab
 * that is on show in its window, and how a viewer and an agent share one tab.
 */
export const DESKTOP_TABS_VERSION = 1;
export const DESKTOP_TABS_PATH = '/v1/browser/tabs';
export const DESKTOP_TABS_SUBPROTOCOL = 'clowdy.browser-tabs.v1';
export const DESKTOP_TABS_MAX_REQUEST_BYTES = 64 * 1024;
/** A picture of the page in base64, and what comes with it. */
export const DESKTOP_TABS_MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const DESKTOP_TABS_MAX_TABS = 100;
export const DESKTOP_TABS_MAX_ATTACHMENTS = 4;

/** Everything a viewer needs of a page, and nothing that reads files, cookies or other targets. */
export const DESKTOP_TAB_METHODS = [
    'Page.startScreencast',
    'Page.stopScreencast',
    'Page.screencastFrameAck',
    'Page.captureScreenshot',
    'Page.getLayoutMetrics',
    'Page.getNavigationHistory',
    'Page.navigate',
    'Page.navigateToHistoryEntry',
    'Page.reload',
    'Page.handleJavaScriptDialog',
    'Input.dispatchMouseEvent',
    'Input.dispatchKeyEvent',
    'Input.insertText',
    'Input.cancelDragging',
] as const;
export type DesktopTabMethod = (typeof DESKTOP_TAB_METHODS)[number];

/** The page events that are passed on. */
export const DESKTOP_TAB_EVENTS = [
    'Page.screencastFrame',
    'Page.frameNavigated',
    'Page.frameDetached',
    'Page.frameStartedLoading',
    'Page.frameStoppedLoading',
    'Page.navigatedWithinDocument',
    'Page.domContentEventFired',
    'Page.javascriptDialogOpening',
] as const;
export type DesktopTabEvent = (typeof DESKTOP_TAB_EVENTS)[number];

const id = z.string().min(1).max(200);
const requestId = z.int().min(1).max(Number.MAX_SAFE_INTEGER);
const attachmentId = z.uuid({ version: 'v4' });
const webAddress = z
    .string()
    .max(2048)
    .refine(value => {
        const url = URL.parse(value);
        return !!url && (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    });
const params = z.record(z.string(), z.unknown());

/** One tab as a viewer sees it in the strip. A page that is no web page is listed without its address and title. */
export const desktopTabSchema = z.strictObject({
    tabId: id,
    url: webAddress.optional(),
    title: z.string().max(512).optional(),
    favicon: z
        .string()
        .max(8 * 1024)
        .regex(/^data:image\//)
        .optional(),
    /** The selected tab of its Space in the app. */
    selected: z.boolean(),
    /** An agent works in it. The user's input takes it over. */
    controlled: z.boolean(),
});
export type DesktopTab = z.infer<typeof desktopTabSchema>;

/** The page's size in CSS pixels, and the device size somebody chose for it. */
export const desktopTabSizeSchema = z.strictObject({
    width: z.number().positive().max(100_000),
    height: z.number().positive().max(100_000),
    viewport: hostedBrowserViewportSchema.nullable(),
});
export type DesktopTabSize = z.infer<typeof desktopTabSizeSchema>;

export const desktopTabAttachedSchema = desktopTabSizeSchema.extend({
    /** The page's main frame, which its events name. */
    frameId: id,
    url: z.string().max(8192),
    chromeMajor: z.string().regex(/^\d{1,4}$/),
});
export type DesktopTabAttached = z.infer<typeof desktopTabAttachedSchema>;

/** From the daemon to the app. Each but `detach` is answered once, with `result` or `error`. */
export const desktopTabsRequestSchema = z.discriminatedUnion('type', [
    /** `DesktopTab[]` */
    z.strictObject({ type: z.literal('list'), id: requestId, spaceId: id }),
    /** Opens a tab without taking the selection or the focus in the app: `{ tabId }`. */
    z.strictObject({ type: z.literal('open'), id: requestId, spaceId: id, url: webAddress }),
    /** `{ closed }`, false for a page that asked to stay. */
    z.strictObject({ type: z.literal('close'), id: requestId, spaceId: id, tabId: id }),
    /** `DesktopTabAttached` */
    z.strictObject({ type: z.literal('attach'), id: requestId, attachmentId, spaceId: id, tabId: id }),
    /** Ends one attachment. The tab stays open. */
    z.strictObject({ type: z.literal('detach'), attachmentId }),
    /** What the protocol answered. */
    z.strictObject({
        type: z.literal('command'),
        id: requestId,
        attachmentId,
        method: z.enum(DESKTOP_TAB_METHODS),
        params,
    }),
    /**
     * `DesktopTabSize`, as it is afterwards. `viewport` is a device size the user chose, which the app shows too.
     * Without one the page takes `autoSize` only while it is not on show in the app.
     */
    z.strictObject({
        type: z.literal('viewport'),
        id: requestId,
        attachmentId,
        viewport: hostedBrowserViewportSchema.nullable(),
        autoSize: hostedBrowserAutoSizeSchema,
    }),
]);
export type DesktopTabsRequest = z.infer<typeof desktopTabsRequestSchema>;

/** From the app to the daemon. */
export const desktopTabsMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('hello'), version: z.literal(DESKTOP_TABS_VERSION) }),
    z.strictObject({ type: z.literal('result'), id: requestId, result: z.unknown() }),
    /** `refused`: Chromium answered the command with this error, so the page is still there. */
    z.strictObject({
        type: z.literal('error'),
        id: requestId,
        message: z.string().max(2048),
        refused: z.boolean().optional(),
    }),
    z.strictObject({ type: z.literal('event'), attachmentId, method: z.enum(DESKTOP_TAB_EVENTS), params }),
    /** The page changed its size by itself: the app's panel, or the tab went on or off show. */
    z.strictObject({ type: z.literal('size'), attachmentId, size: desktopTabSizeSchema }),
    /** The tab closed or its page is gone. An agent that comes or leaves does not end an attachment. */
    z.strictObject({ type: z.literal('detached'), attachmentId }),
]);
export type DesktopTabsMessage = z.infer<typeof desktopTabsMessageSchema>;

/** `GET /v1/projects/:projectId/browser-tabs`: what the device's app has open in this Space. */
export const deviceBrowserTabsSchema = z.discriminatedUnion('state', [
    z.strictObject({ state: z.literal('open'), tabs: z.array(desktopTabSchema).max(DESKTOP_TABS_MAX_TABS) }),
    /** The device has the app's browser, and the app is not running. */
    z.strictObject({ state: z.literal('closed') }),
    /** The device runs a browser of its own instead (`browser-preview`). */
    z.strictObject({ state: z.literal('none') }),
]);
export type DeviceBrowserTabs = z.infer<typeof deviceBrowserTabsSchema>;

/**
 * `POST /v1/projects/:projectId/browser-tabs`. `sessionId` is chosen by the viewer and names the session that
 * `browser-preview/stream` then shows. Ending a session with `browser-preview` `close` leaves the tab open.
 */
export const deviceBrowserTabRequestSchema = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('attach'), sessionId: hostedBrowserSessionIdSchema, tabId: id }),
    z.strictObject({ action: z.literal('open'), sessionId: hostedBrowserSessionIdSchema, url: webAddress }),
    z.strictObject({ action: z.literal('close'), tabId: id }),
]);
export type DeviceBrowserTabRequest = z.infer<typeof deviceBrowserTabRequestSchema>;

export const deviceBrowserTabReplySchema = z.strictObject({
    /** The tab the session shows, for `attach` and `open`. */
    tabId: id.optional(),
    /** For `close`: false when the page asked to stay. */
    closed: z.boolean().optional(),
});
export type DeviceBrowserTabReply = z.infer<typeof deviceBrowserTabReplySchema>;
