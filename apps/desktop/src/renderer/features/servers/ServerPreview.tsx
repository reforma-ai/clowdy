import { Link } from '@clowdy/icons/14';

import { StatusDot } from '../../shared';
import { tildePath } from '../../shared/displayPath';
import { HoverCard } from '../../shared/HoverCard';
import { homeFolder } from '../../shared/homeFolder';
import { SiteIcon } from '../browser/SiteIcon';
import styles from './ServerPreview.module.css';
import { serverAddress, serverCaption, serverDirectory, serverDotTone } from './serverRows';

import type { ServerRow } from './serversStore';

/** What marks a server's row, for the card that opens for it. */
export const SERVER_ROW_SELECTOR = '[data-server-row]';

/**
 * The details of a server's row, in a card that opens beside it: the name, where it answers (with the dot of the port's state) or, for a link, where it leads, the command in
 * a mark of its own and the folder it runs in, and, when the row has something to say about itself, what that is. What a type of entry has none of is left out, so a link has no
 * command and a command with no address has no address. The last line is what the row says of the server's state, whole, also when the row itself is too short to say it.
 * Put anywhere inside the row.
 */
export function ServerPreview({ row, folder, caption }: { row: ServerRow; folder?: string; caption?: string }) {
    const { server } = row;
    const link = server.kind === 'link';
    const address = serverAddress(server);
    const runs = server.command !== '';
    // A link says where it leads above, so its state is told only when it cannot be used.
    const state = link && server.status !== 'invalid' ? undefined : (caption ?? serverCaption(row));

    return (
        <HoverCard rowSelector={SERVER_ROW_SELECTOR}>
            <p className={styles.title}>{server.name}</p>
            {link && server.url !== null && (
                <p className={styles.line}>
                    <SiteIcon url={server.url} fallback={<Link className={styles.mark} aria-hidden />} />
                    <span>{server.url}</span>
                </p>
            )}
            {!link && address !== undefined && (
                <p className={styles.line}>
                    <StatusDot size="sm" tone={serverDotTone(server.status)} />
                    <span className={styles.address}>{address}</span>
                </p>
            )}
            {runs && <code className={styles.command}>{server.command}</code>}
            {runs && folder !== undefined && (
                <p className={styles.folder}>{tildePath(serverDirectory(folder, server.cwd), homeFolder.path)}</p>
            )}
            {state !== undefined && <p className={styles.state}>{state}</p>}
        </HoverCard>
    );
}
