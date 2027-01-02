import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Check, Mcp } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import styles from './McpAuthCard.module.css';
import { StreamPlate } from './StreamCard';

import type { StreamItemBody } from '@clowdy/protocol';

export type McpAuthBody = Extract<StreamItemBody, { kind: 'mcp_auth' }>;

export interface McpSignInAttempt {
    done: Promise<void>;
    cancel: () => void;
}

export interface McpAuthCardProps {
    auth: McpAuthBody;
    /** Starts browser OAuth for this server against the chat's daemon transport. Without it the card is read-only. */
    onSignIn?: (auth: McpAuthBody) => McpSignInAttempt;
    /** Override for tests; defaults to checking `window.desktop?.mcpOAuth`. */
    canSignIn?: boolean;
}

function cleanError(error: unknown, fallback: string): string {
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const line = raw.replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
    return line || fallback;
}

/**
 * A durable MCP OAuth sign-in card in the chat stream. Stays interactive after the turn finishes
 * and across restarts, launches the desktop browser OAuth flow for the chat's target daemon,
 * and settles to "Signed in" once OAuth completes.
 */
export function McpAuthCard({ auth, onSignIn, canSignIn }: McpAuthCardProps) {
    const [signingIn, setSigningIn] = useState(false);
    const [error, setError] = useState<string | undefined>(undefined);
    const attemptRef = useRef<McpSignInAttempt | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            attemptRef.current?.cancel();
            attemptRef.current = null;
        };
    }, []);

    const isPending = auth.state === 'pending';
    const desktopOAuthAvailable = canSignIn ?? Boolean(window.desktop?.mcpOAuth);
    const heading = m.desktop_settings_mcp_sign_in_name({ name: auth.serverName });
    const scopeLabel =
        auth.scope === 'space' && auth.spaceName
            ? m.desktop_conversation_mcp_scope_space({ name: auth.spaceName })
            : auth.scope === 'global'
              ? m.desktop_conversation_mcp_scope_global()
              : undefined;
    const metaLine = [scopeLabel, auth.machine].filter(Boolean).join(', ');

    const start = () => {
        if (!onSignIn || signingIn || !isPending) return;
        setSigningIn(true);
        setError(undefined);
        const attempt = onSignIn(auth);
        attemptRef.current = attempt;
        void attempt.done
            .catch(err => {
                if (attemptRef.current !== attempt || !mountedRef.current) return;
                setError(cleanError(err, m.desktop_settings_mcp_oauth_failed({ name: auth.serverName })));
            })
            .finally(() => {
                if (attemptRef.current !== attempt) return;
                attemptRef.current = null;
                if (mountedRef.current) setSigningIn(false);
            });
    };

    const cancel = () => {
        attemptRef.current?.cancel();
        attemptRef.current = null;
        setSigningIn(false);
    };

    const detailError =
        error ?? (isPending && auth.detail && auth.detail !== 'Sign in required' ? auth.detail : undefined);

    return (
        <StreamPlate role="group" size="lg" settled={!isPending} aria-label={heading}>
            <div className={styles.heading}>
                <Mcp className={styles.headingIcon} aria-hidden />
                <Text weight="medium">{heading}</Text>
                {!isPending && (
                    <div className={styles.outcome}>
                        <Check aria-hidden />
                        <Text>{m.desktop_settings_mcp_signed_in()}</Text>
                    </div>
                )}
            </div>

            {(auth.url || metaLine) && (
                <div className={styles.details}>
                    {auth.url && (
                        <Text variant="sm" color="secondary" className={styles.url}>
                            {auth.url}
                        </Text>
                    )}
                    {metaLine && (
                        <Text variant="xs" color="secondary" className={styles.meta}>
                            {metaLine}
                        </Text>
                    )}
                </div>
            )}

            {isPending && (!onSignIn || !desktopOAuthAvailable) && (
                <>
                    {detailError && (
                        <Text variant="sm" color="danger" className={styles.error}>
                            {detailError}
                        </Text>
                    )}
                    <Text variant="sm" color="secondary">
                        {m.desktop_settings_mcp_oauth_unavailable()}
                    </Text>
                </>
            )}

            {isPending && onSignIn && desktopOAuthAvailable && (
                <div className={styles.actions}>
                    {signingIn ? (
                        <>
                            <Text variant="sm" color="secondary" className={styles.status}>
                                {m.desktop_conversation_mcp_signing_in()}
                            </Text>
                            <Button type="button" size="sm" variant="ghost" color="secondary" onPress={cancel}>
                                {m.common_cancel()}
                            </Button>
                        </>
                    ) : (
                        detailError && (
                            <Text variant="sm" color="danger" className={styles.status}>
                                {detailError}
                            </Text>
                        )
                    )}
                    <Button
                        type="button"
                        size="sm"
                        variant="filled"
                        color="contrast"
                        isPending={signingIn}
                        isDisabled={signingIn}
                        onPress={start}
                        aria-label={heading}
                    >
                        {m.desktop_settings_mcp_sign_in()}
                    </Button>
                </div>
            )}
        </StreamPlate>
    );
}
