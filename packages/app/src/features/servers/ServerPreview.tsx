import { Folder, Globe, TerminalSquare } from '@clowdy/icons/14';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { StatusDot } from '../../shared';
import { tildePath } from '../../shared/displayPath';
import { HoverCard } from '../../shared/HoverCard';
import { homeFolder } from '../../shared/homeFolder';
import styles from './ServerPreview.module.css';
import { serverTypeIcon } from './serverIcon';
import {
    serverAddress,
    serverCaption,
    serverDirectory,
    serverDotTone,
    serverStateLabel,
    serverType,
} from './serverRows';

import type { ReactNode } from 'react';
import type { ServerRow } from './serversStore';

/** What marks a server's row, for the card that opens for it. */
export const SERVER_ROW_SELECTOR = '[data-server-row]';

/** A detail of the entry, after the icon of what it is: where it answers or leads, the command, the folder. */
function Detail({ icon, children }: { icon: ReactNode; children: ReactNode }) {
    return (
        <p className={styles.detail}>
            <span className={styles.mark} aria-hidden>
                {icon}
            </span>
            <span className={styles.value}>{children}</span>
        </p>
    );
}

/**
 * The details of a server's row, in a card that opens beside it. The header is the icon of the kind of entry (a link's is its site's), the name, and at its end the state in a word with
 * the dot of the port. Under a separator come the details, each after an icon: where it answers (or, for a link, where it leads), the command, the folder it runs in. What a kind of entry has none of is
 * left out, so a link has no command and a command with no address has no address. When the row has more to say of the state than the word (why a server ended, that it was edited after it
 * started, why it cannot start), that is the last line, whole, also when the row itself is too short to say it. Put anywhere inside the row.
 */
export function ServerPreview({ row, folder, caption }: { row: ServerRow; folder?: string; caption?: string }) {
    const transport = useOptionalPlaceTransport();
    const home = homeFolder.forTransport(transport);
    const { server } = row;
    const link = server.kind === 'link';
    const address = serverAddress(server);
    const runs = server.command !== '';
    const label = serverStateLabel(row);
    // The state is the word in the corner; a longer phrase than the word is a note of its own below, and a link says where it leads above, so it has one only when it cannot be used.
    const full = link && server.status !== 'invalid' ? undefined : (caption ?? serverCaption(row));
    const note = full !== undefined && full !== label ? full : undefined;
    const tone = serverDotTone(server.status);
    const where = link ? server.url : address;
    const details = where !== null && where !== undefined;
    const hasBody = details || runs || note !== undefined;

    return (
        <HoverCard rowSelector={SERVER_ROW_SELECTOR}>
            <div className={styles.header} data-separated={hasBody || undefined}>
                <span className={styles.icon} aria-hidden>
                    {serverTypeIcon(server, serverType(server))}
                </span>
                <p className={styles.title}>{server.name}</p>
                {label !== undefined && (
                    <span className={styles.status} data-tone={tone}>
                        <StatusDot size="sm" tone={tone} />
                        {label}
                    </span>
                )}
            </div>
            {details && <Detail icon={<Globe />}>{where}</Detail>}
            {runs && (
                <Detail icon={<TerminalSquare />}>
                    <code className={styles.command}>{server.command}</code>
                </Detail>
            )}
            {runs && folder !== undefined && (
                <Detail icon={<Folder />}>{tildePath(serverDirectory(folder, server.cwd), home)}</Detail>
            )}
            {note !== undefined && <p className={styles.note}>{note}</p>}
        </HoverCard>
    );
}
