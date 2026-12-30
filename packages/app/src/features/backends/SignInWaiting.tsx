import { Button } from '@clowdy/components/Button';
import { CopyButton, copyWithFeedback } from '@clowdy/components/CopyButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { openExternalUrl } from '@clowdy/lib/externalLink';

import styles from './Backends.module.css';
import { connectionName } from './backendsView';

import type { BackendConnection, BackendSignInPending } from '../../bridge/backends';

/**
 * What a waiting browser sign-in shows: a browser prompt when loopback is active, or the manual code fallback. With `authorizeUrl` the browser is not open yet: it will cover the
 * app, so the person takes the code first and opens it from here, as many times as it takes.
 */
export function SignInWaiting({
    code,
    loopback = false,
    authorizeUrl,
    serverName,
}: {
    code: string | undefined;
    loopback?: boolean;
    authorizeUrl?: string;
    serverName?: string;
}) {
    if (!loopback && code && authorizeUrl)
        return <SignInCode code={code} authorizeUrl={authorizeUrl} serverName={serverName} />;

    return (
        <Text variant="sm" color="secondary" role="status">
            {loopback ? (
                m.desktop_connections_continue_in_your_browser()
            ) : code ? (
                <>
                    {m.desktop_connections_type_this_code_in_your_browser()}
                    <span className={styles.code} data-verification-code>
                        {code}
                    </span>
                </>
            ) : (
                m.desktop_connections_opening_your_browser()
            )}
        </Text>
    );
}

/** Who asks for the code: the connection by its name, or the address of a server that has none yet. */
export function signInServerName(connections: readonly BackendConnection[], pending: BackendSignInPending): string {
    const connection = connections.find(({ id }) => id === pending.connectionId);
    return connection ? connectionName(connection) : new URL(pending.url).host;
}

function SignInCode({ code, authorizeUrl, serverName }: { code: string; authorizeUrl: string; serverName?: string }) {
    const openBrowser = () => openExternalUrl(authorizeUrl);

    return (
        <div className={styles.codeFirst}>
            <div className={styles.codeFirstText} role="status">
                <Text variant="sm" color="secondary" align="center">
                    {serverName
                        ? m.desktop_connections_enter_code_to_sign_in_to({ server: serverName })
                        : m.desktop_connections_enter_code_to_sign_in()}
                </Text>
                <span className={styles.codeLarge} data-verification-code>
                    {code}
                </span>
            </div>
            <Button
                size="lg"
                color="contrast"
                fullWidth
                onPress={() => {
                    // Not one after the other: a browser opens a page only while the press counts, and without the copy the code is still here to type.
                    copyWithFeedback(code, () => undefined);
                    openBrowser();
                }}
            >
                {m.desktop_connections_copy_code_and_open_browser()}
            </Button>
            <div className={styles.codeFirstActions}>
                <CopyButton value={code} variant="filled" color="secondary" size="lg" fullWidth>
                    {m.desktop_connections_copy_code()}
                </CopyButton>
                <Button variant="filled" color="secondary" size="lg" fullWidth onPress={openBrowser}>
                    {m.desktop_connections_open_browser()}
                </Button>
            </div>
        </div>
    );
}
