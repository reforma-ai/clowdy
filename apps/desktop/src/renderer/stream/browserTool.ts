import { firstString, isBrowserCall } from './toolView';

import type { StreamItemBody } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/**
 * The site a call opened, for its card: an explicit navigation tool of another agent (`browser_navigate`), or the daemon's own browser call that opened a
 * page (the daemon writes the address it landed on as `input.url`). Only an exact http or https address without credentials counts.
 */
export function browserNavigationUrl(call: ToolBody): string | undefined {
    if (
        call.state !== 'done' ||
        call.error ||
        !(isBrowserCall(call.name) || /(?:^|[_.:/-])browser(?:__|[_.:/-])(?:navigate|open|goto)$/i.test(call.name))
    )
        return;
    const value = firstString(call.input, ['url']);
    if (!value || value.length > 8192) return;
    const url = URL.parse(value);
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return;
    return url.href;
}

/** The title of the page the daemon's browser call opened. */
export function browserPageTitle(call: ToolBody): string | undefined {
    return isBrowserCall(call.name) ? firstString(call.input, ['pageTitle'])?.trim().slice(0, 200) : undefined;
}

/** The desktop tab the daemon's browser call opened its page in, so its card can show that very tab again while it is open. */
export function browserPageTabId(call: ToolBody): string | undefined {
    if (!isBrowserCall(call.name)) return;
    const value = firstString(call.input, ['tabId']);
    return value && /^[\w-]{1,200}$/.test(value) ? value : undefined;
}

/** A tool that actually drives a browser or computer may return action screenshots. */
export function isVisualAction(call: ToolBody): boolean {
    return /browser|computer|playwright|puppeteer|cua[_-]?repl|orca/i.test(call.name) && !browserNavigationUrl(call);
}
