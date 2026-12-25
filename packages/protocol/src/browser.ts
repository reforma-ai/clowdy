import { z } from 'zod';

/**
 * What the daemon's browser broker and the desktop's browser control say to each other over `GET /v1/browser/control`, a WebSocket the desktop opens (the token
 * travels as a subprotocol, as a terminal stream's does). The daemon owns the runs and the leases; the desktop owns the tabs. Both import this file, so the actions,
 * the results and the sentences a model reads exist once.
 *
 * - The desktop opens with a `hello`: the contract version it speaks and the actions it answers. The shell ships only with a shell release while the daemon ships over
 *   the air, so a new daemon can meet an old desktop. The broker sends no action to a connection that has not said hello with `BROWSER_CONTRACT_VERSION`, or to one whose
 *   hello does not list that action, and the tool says `BROWSER_ERROR.updateRequired` in place of failing on an action the desktop has never heard of. Raise the version
 *   with any change to an action, a result or a message that an older desktop would misread.
 * - The daemon sends one `BrowserActionRequest` at a time per lease, bound to the run and the chat that own the lease: neither an agent nor the desktop names its own.
 * - The desktop answers with a `BrowserResultMessage` carrying the request's `actionId`: a result for any other action, or for a lease that has ended, is dropped.
 */

/** The version of this contract; see the notes above for when to raise it. */
export const BROWSER_CONTRACT_VERSION = 7;

/** A lease is what a run holds over one tab: it works, the user paused it, the agent handed the page to the user, or it is over. Only a crashed page or an input that cannot be sent destroys the page. */
export const BROWSER_LEASE_STATES = ['active', 'paused', 'handed_off', 'ended'] as const;
export type BrowserLeaseState = (typeof BROWSER_LEASE_STATES)[number];

/** Limits both sides check, so neither trusts the other's input. */
export const MAX_BROWSER_URL_CHARS = 8192;
export const MAX_BROWSER_TYPED_CHARS = 16_000;
export const MAX_BROWSER_RESULT_TEXT_CHARS = 100_000;
/** The most base64 characters of one capture. */
export const MAX_BROWSER_IMAGE_CHARS = 4 * 1024 * 1024;

const id = z.string().min(1).max(200);
const url = z.string().min(1).max(MAX_BROWSER_URL_CHARS);
/** A numbered line of the page the agent read; it carries the generation it was read in, which the desktop checks. */
const ref = z.number().int().min(1).max(1_000_000_000);
/**
 * The sides of a viewport the desktop draws a page at, in CSS pixels, and the pixel ratios it may ask for. The desktop's own list of devices (`shared/browserDevices.ts`)
 * keeps the same limits, and a test holds them equal.
 */
export const BROWSER_VIEWPORT_LIMITS = { minSize: 200, maxSize: 3840, minRatio: 1, maxRatio: 4 } as const;
const viewportSize = z.number().int().min(BROWSER_VIEWPORT_LIMITS.minSize).max(BROWSER_VIEWPORT_LIMITS.maxSize);

/** A point in CSS pixels of the viewport. */
const coordinate = z.number().finite().min(0).max(32_768);
/** What an action points at: a numbered line of the page or, for a canvas and the widgets that have no line, a point. */
const target = z.union([z.object({ ref }).strict(), z.object({ x: coordinate, y: coordinate }).strict()]);
const modifier = z.enum(['alt', 'control', 'meta', 'shift']);
/** A short title supplied by the daemon for the active browser call. */
export const browserCallTitleSchema = z.string().trim().min(1).max(120);

/** A document identity contains no path, page content, or title. An opaque origin is never an implicit grant. */
const documentGeneration = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const siteOrigin = z
    .string()
    .max(MAX_BROWSER_URL_CHARS)
    .refine(value => {
        try {
            const parsed = new URL(value);
            return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === value;
        } catch {
            return false;
        }
    });
export const browserDocumentSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('site'), origin: siteOrigin, generation: documentGeneration }).strict(),
    z.object({ kind: z.literal('local-file'), generation: documentGeneration }).strict(),
    z.object({ kind: z.literal('opaque'), generation: documentGeneration }).strict(),
]);
export const browserContextSchema = z
    .object({
        generation: documentGeneration,
        top: browserDocumentSchema,
        frames: z.array(browserDocumentSchema).max(256),
        /** False means the desktop cannot prove that its frame inventory is complete. */
        complete: z.boolean(),
    })
    .strict();
export type BrowserDocument = z.infer<typeof browserDocumentSchema>;
export type BrowserContext = z.infer<typeof browserContextSchema>;

export const BROWSER_OBSERVE_MODES = ['viewport', 'full', 'interactive'] as const;
export const BROWSER_NAVIGATE_HISTORY = ['back', 'forward', 'reload'] as const;
export const BROWSER_SCROLL_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
export const BROWSER_LOG_LEVELS = ['debug', 'info', 'log', 'warning', 'error', 'exception', 'network'] as const;
export const BROWSER_HANDOFF_REASONS = ['authentication', 'captcha', 'user_requested', 'other'] as const;

/** The actions of one tab. `open` makes the tab a lease holds; every other action names that lease in its request. */
export const browserActionSchema = z.discriminatedUnion('type', [
    z
        .object({
            type: z.literal('open'),
            url,
            attachSelected: z.boolean().optional(),
            resume: z.boolean().optional(),
            newTab: z.boolean().optional(),
            blank: z.boolean().optional(),
            navigateSelected: z.boolean().optional(),
            tabId: id.optional(),
        })
        .strict(),
    /** Origin and document identities only; never page content. */
    z.object({ type: z.literal('context') }).strict(),
    // Either an address to go to or a step in the page's history, never both.
    z
        .object({
            type: z.literal('navigate'),
            url: url.optional(),
            history: z.enum(BROWSER_NAVIGATE_HISTORY).optional(),
        })
        .strict()
        .refine(action => (action.url === undefined) !== (action.history === undefined), {
            message: 'navigate takes an address or a history step',
        }),
    /** The numbered text of the page: the visible part by default, a diff against the last read unless `full` asks for the whole. */
    z
        .object({
            type: z.literal('observe'),
            mode: z.enum(BROWSER_OBSERVE_MODES).optional(),
            full: z.boolean().optional(),
        })
        .strict(),
    z
        .object({
            type: z.literal('find'),
            role: z.string().min(1).max(64).optional(),
            name: z.string().min(1).max(500).optional(),
            text: z.string().min(1).max(500).optional(),
            max: z.number().int().min(1).max(200).optional(),
        })
        .strict(),
    z
        .object({
            type: z.literal('click'),
            target,
            count: z.number().int().min(1).max(3).optional(),
            button: z.enum(['left', 'middle', 'right']).optional(),
            modifiers: z.array(modifier).max(4).optional(),
        })
        .strict(),
    z.object({ type: z.literal('hover'), target }).strict(),
    z
        .object({
            type: z.literal('drag'),
            from: target,
            to: target,
            steps: z.number().int().min(1).max(200).optional(),
        })
        .strict(),
    /** Text into the focused element, or into the line `ref` names. */
    z.object({ type: z.literal('type'), ref: ref.nullable(), text: z.string().max(MAX_BROWSER_TYPED_CHARS) }).strict(),
    z
        .object({
            type: z.literal('paste'),
            ref: ref.nullable(),
            text: z.string().max(MAX_BROWSER_TYPED_CHARS),
            format: z.enum(['text', 'md', 'html']),
        })
        .strict(),
    z.object({ type: z.literal('markTab'), marker: z.enum(['deliverable', 'handoff']) }).strict(),
    z
        .object({
            type: z.literal('key'),
            ref: ref.nullable(),
            key: z
                .string()
                .min(1)
                .max(64)
                .regex(/^[a-zA-Z0-9+ _-]+$/),
        })
        .strict(),
    z.object({ type: z.literal('setValue'), ref, value: z.string().max(MAX_BROWSER_TYPED_CHARS) }).strict(),
    z
        .object({
            type: z.literal('selectText'),
            ref,
            text: z.string().min(1).max(MAX_BROWSER_TYPED_CHARS),
            prefix: z.string().max(MAX_BROWSER_TYPED_CHARS).optional(),
            suffix: z.string().max(MAX_BROWSER_TYPED_CHARS).optional(),
            selectionType: z.enum(['text', 'cursor_before', 'cursor_after']).optional(),
        })
        .strict(),
    z.object({ type: z.literal('select'), ref, option: z.string().min(1).max(1000) }).strict(),
    z
        .object({
            type: z.literal('scroll'),
            target,
            direction: z.enum(BROWSER_SCROLL_DIRECTIONS),
            pages: z.number().finite().min(0.1).max(50).optional(),
        })
        .strict(),
    z
        .object({
            type: z.literal('screenshot'),
            clip: z
                .object({
                    x: coordinate,
                    y: coordinate,
                    width: z.number().finite().min(1).max(32_768),
                    height: z.number().finite().min(1).max(32_768),
                })
                .strict()
                .optional(),
            fullPage: z.boolean().optional(),
        })
        .strict(),
    /**
     * The size the page is drawn at. With `width` and `height` it is set (a phone, a tablet or any size, with its touch and mobile user agent when `mobile`), with `reset`
     * the page fills the panel again, with neither the answer is the size it has now. The person's toolbar shows what the agent sets, and the person may change it: the last
     * one wins. Clicks and screenshots follow the size.
     */
    z
        .object({
            type: z.literal('viewport'),
            width: viewportSize.optional(),
            height: viewportSize.optional(),
            mobile: z.boolean().optional(),
            deviceScaleFactor: z
                .number()
                .finite()
                .min(BROWSER_VIEWPORT_LIMITS.minRatio)
                .max(BROWSER_VIEWPORT_LIMITS.maxRatio)
                .optional(),
            reset: z.literal(true).optional(),
        })
        .strict()
        .refine(
            action => {
                const sets = action.width !== undefined || action.height !== undefined;
                if (action.reset) return !sets && action.mobile === undefined && action.deviceScaleFactor === undefined;
                if (sets) return action.width !== undefined && action.height !== undefined;
                return action.mobile === undefined && action.deviceScaleFactor === undefined;
            },
            { message: 'A viewport is a width and a height, or a reset, or nothing' }
        ),
    /** The console, exceptions and failed requests the desktop buffered since the last read. */
    z
        .object({
            type: z.literal('logs'),
            levels: z.array(z.enum(BROWSER_LOG_LEVELS)).max(BROWSER_LOG_LEVELS.length).optional(),
            limit: z.number().int().min(1).max(500).optional(),
        })
        .strict(),
    /** Answers the dialog the page has open: `accept` with the text a prompt asks for, or `dismiss`. */
    z
        .object({
            type: z.literal('dialog'),
            action: z.enum(['accept', 'dismiss']),
            text: z.string().max(MAX_BROWSER_TYPED_CHARS).optional(),
        })
        .strict(),
    /** The agent gives the page to the user: the lease moves to `handed_off` and the run should end its turn. */
    z
        .object({
            type: z.literal('handoff'),
            reason: z.enum(BROWSER_HANDOFF_REASONS),
            message: z.string().max(500).optional(),
        })
        .strict(),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;
export type BrowserActionType = BrowserAction['type'];

/** The names of the actions, in the order above. */
export const BROWSER_ACTION_TYPES: readonly BrowserActionType[] = browserActionSchema.options.map(
    option => option.shape.type.value
);

/** A capture. The model's own (`image`) is a PNG or a JPEG; the one for the chat (`uiImage`) is a JPEG. */
const image = z
    .object({ mimeType: z.enum(['image/png', 'image/jpeg']), data: z.string().min(1).max(MAX_BROWSER_IMAGE_CHARS) })
    .strict();
export type BrowserImage = z.infer<typeof image>;

/** Space-scoped browser metadata; file and opaque addresses are withheld. */
export const browserTabInventorySchema = z
    .array(
        z
            .object({
                id,
                url: url.optional(),
                title: z.string().max(2048).optional(),
                ownedBlank: z.literal(true).optional(),
                marker: z.enum(['deliverable', 'handoff']).optional(),
            })
            .strict()
    )
    .max(1000);

/** What every action answers with: where the tab is now, and what the action produced. The desktop clips `url` and `title` to these limits: a longer one fails the action. */
export const browserResultSchema = z
    .object({
        url: z.string().max(MAX_BROWSER_URL_CHARS),
        title: z.string().max(2048),
        /** Moves on every change of the main frame's document and when the renderer is lost; a ref read in an older one is stale. */
        generation: z.number().int().min(0),
        /** The actual desktop tab ID, when supplied by the desktop. */
        tabId: id.optional(),
        text: z.string().max(MAX_BROWSER_RESULT_TEXT_CHARS).optional(),
        /** For the model, only when it asked for it (`screenshot`). */
        image: image.optional(),
        /** For the chat's row and history, never for the model. */
        uiImage: image.optional(),
        /** How long ago the user last used the page, when they did while the action ran. */
        userActiveMs: z.number().int().min(0).optional(),
        /** What happened to the page that the script should know: a dialog opened, a popup was denied, a download was cancelled, errors are waiting in the console. */
        notices: z.array(z.string().max(500)).max(20).optional(),
    })
    .strict();
export type BrowserResult = z.infer<typeof browserResultSchema>;

/** The daemon asks for one action. `runId` and `chatId` are the lease's, set by the daemon. */
export const browserActionRequestSchema = z
    .object({
        type: z.literal('action'),
        actionId: id,
        leaseId: id,
        runId: id,
        chatId: id,
        spaceId: id,
        action: browserActionSchema,
        /** Daemon-only fallback for the automatic navigation card; never part of the agent action schema. */
        navigationThumbnail: z.literal(true).optional(),
        permit: browserContextSchema.optional(),
        callTitle: browserCallTitleSchema.optional(),
    })
    .strict();
export type BrowserActionRequest = z.infer<typeof browserActionRequestSchema>;

/** A lease has ended; the desktop must stop its work and release control of its tab. */
export const browserEndRequestSchema = z.object({ type: z.literal('end'), leaseId: id }).strict();
/** Clear or update a pane title without reading the page or dispatching an action. */
export const browserActivityRequestSchema = z
    .object({ type: z.literal('activity'), leaseId: id, callTitle: browserCallTitleSchema.optional() })
    .strict();
export const nativeComputerRequestSchema = z
    .object({
        type: z.literal('native-computer'),
        actionId: id,
        runId: id,
        chatId: id,
        name: z.enum([
            'list_apps',
            'list_apps_structured',
            'get_app_state',
            'click',
            'type_text',
            'press_key',
            'paste',
            'scroll',
            'screenshot',
            'list_app_windows',
            'select_app_window',
            'window_screenshot',
            'window_click',
            'window_drag',
            'window_scroll',
            'set_value',
            'select_text_exact',
            'secondary_action',
            'launch_app',
            'activate_app',
            'browser_tabs',
            'browser_close_tab',
        ]),
        arguments: z.string().max(32000),
    })
    .strict();
export type NativeComputerRequest = z.infer<typeof nativeComputerRequestSchema>;
export const nativeComputerCancelSchema = z
    .object({ type: z.literal('native-computer-cancel'), actionId: id })
    .strict();
export const browserRequestSchema = z.discriminatedUnion('type', [
    browserActionRequestSchema,
    browserEndRequestSchema,
    browserActivityRequestSchema,
    nativeComputerRequestSchema,
    nativeComputerCancelSchema,
]);
export type BrowserRequest = z.infer<typeof browserRequestSchema>;

/**
 * The desktop's first message. `actions` are the names it answers, as text: a newer desktop may list one this daemon has never heard of, or add a field
 * to its hello, and that must reach the broker as another version, not close the connection. So this is the one message that is not strict.
 */
export const browserHelloSchema = z.object({
    type: z.literal('hello'),
    version: z.number().int().min(0),
    actions: z.array(z.string().min(1).max(64)).max(64),
});
export type BrowserHello = z.infer<typeof browserHelloSchema>;

/** The answer to the action `actionId`: a result, or an error that is one sentence a model can act on. The broker checks the result's shape, so a bad one fails that action only. */
export const browserResultMessageSchema = z
    .object({
        type: z.literal('result'),
        leaseId: id,
        actionId: id,
        result: z.unknown().optional(),
        error: z.string().max(2048).optional(),
    })
    .strict();
export type BrowserResultMessage = z.infer<typeof browserResultMessageSchema>;

/** What the daemon accepts from the desktop. */
export const browserStateMessageSchema = z
    .object({ type: z.literal('state'), leaseId: id, state: z.enum(['active', 'paused', 'handed_off', 'ended']) })
    .strict();
export const nativeComputerResultSchema = z
    .object({
        type: z.literal('native-computer-result'),
        actionId: id,
        result: z
            .string()
            .max(4 * 1024 * 1024)
            .optional(),
        error: z.string().max(2048).optional(),
    })
    .strict();

export const browserDesktopMessageSchema = z.discriminatedUnion('type', [
    browserStateMessageSchema,
    browserHelloSchema,
    browserResultMessageSchema,
    nativeComputerResultSchema,
]);
export type BrowserDesktopMessage = z.infer<typeof browserDesktopMessageSchema>;

/**
 * The errors of the contract, each one sentence with no stack, written for a model in the middle of a task. A ref is the number of a line of the page the
 * agent read; `by` is the line that covers it (`31 button "Cookie banner"`).
 */
export const BROWSER_ERROR = {
    staleRef: (ref: number) => `Ref ${ref} is stale: the page changed. Read the page again.`,
    missingRef: (ref: number) => `Ref ${ref} does not exist. Read the page again.`,
    coveredRef: (ref: number, by: string) => `Ref ${ref} is covered by ${by}. Close or scroll it away first.`,
    offscreenRef: (ref: number) => `Ref ${ref} is outside the visible area and could not be scrolled into view.`,
    disabledRef: (ref: number) => `Ref ${ref} is disabled.`,
    hiddenRef: (ref: number) => `Ref ${ref} is not visible.`,
    tabHidden: 'The browser tab is not visible. Ask the user to bring it back.',
    noSelectedPage: 'No browser page is selected',
    paused: 'The user paused the browser. Ask in chat before continuing.',
    userIntervened: 'The user interacted with this tab. Read the current page before continuing.',
    revoked: 'Browser control was revoked',
    otherChat: 'This browser tab belongs to another chat',
    debuggerUnavailable: 'Browser debugger is unavailable',
    tabUnavailable: 'Browser tab is unavailable',
    previousPageUnavailable: 'The previous browser page is unavailable',
    tooManyTabs: 'Too many browser tabs are controlled or waiting to finish',
    tabBusy: 'Browser tab is busy',
    dialogOpen: 'A browser dialog is open. Answer it before continuing.',
    noDialogOpen: 'No browser dialog is open',
    dialogBusy: 'Browser dialog is busy',
    unsupportedDialog: 'Unsupported browser dialogs can only be dismissed',
    promptUnsupported: 'Prompt dialogs are not supported',
    dialogsNotClosed: 'Browser dialogs did not close',
    localAttachmentRequired: 'Local pages require an existing selected-file attachment',
    optionUnavailable: 'Option is not available',
    tabClosing: 'Browser tab close is still pending',
    /** The daemon or the desktop speaks another version of this contract, or the desktop does not list the action. */
    updateRequired: 'Update Clowdy to use the browser',
    /** The desktop answers it for an action it lists but has not built yet. The broker checks the list first, so a model does not read it. */
    unsupported: 'unsupported',
    invalidAction: 'Invalid browser action',
    remoteUnavailable: 'Browser control is unavailable for remote environments',
} as const;

const SAFE_STATIC_BROWSER_ERRORS: readonly string[] = [
    BROWSER_ERROR.tabHidden,
    BROWSER_ERROR.noSelectedPage,
    BROWSER_ERROR.paused,
    BROWSER_ERROR.userIntervened,
    BROWSER_ERROR.updateRequired,
    BROWSER_ERROR.remoteUnavailable,
    BROWSER_ERROR.unsupported,
    BROWSER_ERROR.invalidAction,
    BROWSER_ERROR.revoked,
    BROWSER_ERROR.otherChat,
    BROWSER_ERROR.debuggerUnavailable,
    BROWSER_ERROR.tabUnavailable,
    BROWSER_ERROR.previousPageUnavailable,
    BROWSER_ERROR.tooManyTabs,
    BROWSER_ERROR.tabBusy,
    BROWSER_ERROR.dialogOpen,
    BROWSER_ERROR.noDialogOpen,
    BROWSER_ERROR.dialogBusy,
    BROWSER_ERROR.unsupportedDialog,
    BROWSER_ERROR.promptUnsupported,
    BROWSER_ERROR.dialogsNotClosed,
    BROWSER_ERROR.localAttachmentRequired,
    BROWSER_ERROR.optionUnavailable,
    BROWSER_ERROR.tabClosing,
    'The owned blank tab is unavailable',
    'Blank creation requires a new browser tab',
    'Invalid blank-tab navigation',
    'A resumed tab cannot attach a selected page',
    'A new tab cannot reuse an existing browser lease',
    'A browser tab is already controlled',
    'Browser lease is unavailable',
    'Browser frame inventory is unavailable',
    'Browser context changed',
    'Page changed during drag',
    'Could not inspect drag source',
    'Native drag and drop is not available for this element.',
    'Browser cursor is unavailable',
    'Browser cleanup was uncertain',
    'Browser object cleanup failed',
    'Browser space changed',
    'Browser is closing',
    'No space is open',
    'Invalid browser address',
    'This element does not support text selection',
    'Secure fields require user input',
    'Text selection must match exactly once',
    'Text selection failed',
];

/** Returns `message` when it is a fixed, page-free contract error for `action`, else `'Browser action failed'`. */
export function safeBrowserError(message: string, action?: BrowserAction): string {
    if (SAFE_STATIC_BROWSER_ERRORS.includes(message)) return message;
    if (action) {
        const refs = [
            'ref' in action ? action.ref : undefined,
            'target' in action && 'ref' in action.target ? action.target.ref : undefined,
            'from' in action && 'ref' in action.from ? action.from.ref : undefined,
            'to' in action && 'ref' in action.to ? action.to.ref : undefined,
        ];
        for (const ref of refs) {
            if (
                typeof ref === 'number' &&
                [
                    BROWSER_ERROR.staleRef(ref),
                    BROWSER_ERROR.missingRef(ref),
                    BROWSER_ERROR.offscreenRef(ref),
                    BROWSER_ERROR.disabledRef(ref),
                    BROWSER_ERROR.hiddenRef(ref),
                ].includes(message)
            )
                return message;
        }
    }
    return 'Browser action failed';
}
