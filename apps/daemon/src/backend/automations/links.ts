import { parseRemote } from '../../git/githubRemote';
import { remoteHost } from '../../git/writeEnv';

import type { AutomationPullRequest, AutomationPullRequestLink } from '@clowdy/protocol';

const MAX_TEXT = 300;

/** The name of a host without its port: the one for Git and the one for pages may differ. */
const nameOf = (host: string) => host.replace(/:\d+$/, '').toLowerCase();

/** The Git host a folder's address names. */
export const hostOfFolder = (address: string): string | undefined => {
    const host = parseRemote(address)?.host ?? remoteHost(address);
    return host === undefined ? undefined : nameOf(host);
};

/** An address a person may open: `https` without a login in it, on the Git host of the folder. Without a known host there is none. */
function addressOf(text: string, host: string | undefined): string | undefined {
    if (!URL.canParse(text)) return undefined;
    const url = new URL(text);
    const isOpen =
        url.protocol === 'https:' &&
        url.username === '' &&
        url.password === '' &&
        host !== undefined &&
        url.hostname === host;
    return isOpen ? url.href : undefined;
}

/** A device can name any address, and a person who reads the run trusts what they can click. So an address that is not on the host of the folder is only text. */
export function pullRequestLink(
    { url, ...rest }: AutomationPullRequest,
    host: string | undefined
): AutomationPullRequestLink {
    const address = addressOf(url, host);
    return { ...rest, ...(address ? { url: address } : { text: url.replace(/\p{Cc}/gu, ' ').slice(0, MAX_TEXT) }) };
}
