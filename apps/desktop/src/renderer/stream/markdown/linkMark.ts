import { Bitbucket, Codeberg, Figma, Github, Gitlab, Linear, Notion, Npm, Slack } from '@clowdy/icons/logo';

type Mark = typeof Github;

export interface LinkMark {
    /** The service, as the link's mark is named. */
    name: string;
    Mark: Mark;
}

/**
 * Hosts a chat link draws a mark for. A subdomain counts (`gist.github.com`); a lookalike (`notgithub.com`) does not.
 * The mark is one the app already has: the page cannot load a remote favicon.
 */
const SERVICES: { host: string; name: string; Mark: Mark }[] = [
    { host: 'github.com', name: 'GitHub', Mark: Github },
    { host: 'github.io', name: 'GitHub', Mark: Github },
    { host: 'gitlab.com', name: 'GitLab', Mark: Gitlab },
    { host: 'bitbucket.org', name: 'Bitbucket', Mark: Bitbucket },
    { host: 'codeberg.org', name: 'Codeberg', Mark: Codeberg },
    { host: 'figma.com', name: 'Figma', Mark: Figma },
    { host: 'linear.app', name: 'Linear', Mark: Linear },
    { host: 'notion.so', name: 'Notion', Mark: Notion },
    { host: 'notion.site', name: 'Notion', Mark: Notion },
    { host: 'slack.com', name: 'Slack', Mark: Slack },
    { host: 'npmjs.com', name: 'npm', Mark: Npm },
    { host: 'npmjs.org', name: 'npm', Mark: Npm },
];

/** The service mark for an https link the app knows, and nothing for any other address. */
export function linkMark(href: string): LinkMark | undefined {
    const url = URL.parse(href);
    const host = url?.hostname.replace(/\.$/, '');

    if (url?.protocol !== 'https:' || !host) return undefined;

    return SERVICES.find(service => host === service.host || host.endsWith(`.${service.host}`));
}
