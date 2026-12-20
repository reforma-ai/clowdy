import { Link, Server, TerminalSquare } from '@clowdy/icons/14';

import { SiteIcon } from '../browser/SiteIcon';

import type { ServerInfo } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { ServerType } from './serverRows';

/**
 * The icon that tells the three kinds of entry apart at a glance: a server, a command that runs in a terminal, a link to an address. A link wears the icon of its site once the browser has
 * shown that site's page (`siteIcons`), and the link mark until then. The row and the card of the row draw the same one.
 */
export function serverTypeIcon(server: ServerInfo, type: ServerType): ReactNode {
    switch (type) {
        case 'server':
            return <Server />;
        case 'command':
            return <TerminalSquare />;
        case 'link':
            return <SiteIcon url={server.url} fallback={<Link />} />;
    }
}
