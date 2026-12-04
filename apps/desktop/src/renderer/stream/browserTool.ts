import { firstString } from './toolView';

import type { StreamItemBody } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** Restrict browser previews to explicit navigation tools with a safe, exact address. */
export function browserNavigationUrl(call: ToolBody): string | undefined {
    if (
        call.state !== 'done' ||
        call.error ||
        !/(?:^|[_.:/-])browser(?:__|[_.:/-])(?:navigate|open|goto)$/i.test(call.name)
    )
        return;
    const value = firstString(call.input, ['url']);
    if (!value || value.length > 8192) return;
    const url = URL.parse(value);
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return;
    return url.href;
}

/** A tool that actually drives a browser or computer may return action screenshots. */
export function isVisualAction(call: ToolBody): boolean {
    return /browser|computer|playwright|puppeteer|cua[_-]?repl|orca/i.test(call.name) && !browserNavigationUrl(call);
}
