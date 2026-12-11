import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import { useEffect, useRef, useState } from 'react';

import styles from './administration/Administration.module.css';
import { AuthError, auth, type Session } from './auth';

import type { BackendBrowserAccount } from '@clowdy/protocol';

export function AccountEmail({ session }: { session: Session }) {
    const [account, setAccount] = useState<BackendBrowserAccount>();
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [sent, setSent] = useState(false);
    const [pending, setPending] = useState(false);
    const busy = useRef(false);
    useEffect(() => {
        let active = true;
        void auth<BackendBrowserAccount>('account')
            .then(result => {
                if (active && result.id === session.userId) setAccount(result);
            })
            .catch(() => {
                if (active) setError('Couldn’t load your email address');
            });
        return () => {
            active = false;
        };
    }, [session.userId]);
    return (
        <form
            className={`${styles.form} ${styles.accountEmailForm}`}
            onSubmit={event => {
                event.preventDefault();
                if (busy.current || !account) return;
                busy.current = true;
                setPending(true);
                setError('');
                setSent(false);
                void auth('email', { email, password }, session.csrf)
                    .then(() => setSent(true))
                    .catch(cause => setError(cause instanceof AuthError ? cause.message : 'Couldn’t send the email'))
                    .finally(() => {
                        busy.current = false;
                        setPending(false);
                        setPassword('');
                    });
            }}
        >
            {account && (
                <Text>
                    {account.email
                        ? `Verified email: ${account.email}`
                        : 'Add a verified email to recover your account'}
                </Text>
            )}
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {sent && <Text role="status">Check your email to confirm the address. A new email can take a minute.</Text>}
            {account?.login === null && (
                <Text>Set a password through password recovery before changing your email</Text>
            )}
            <Input
                type="email"
                aria-label="Email address"
                placeholder="Email address"
                className={styles.compactField}
                autoComplete="email"
                value={email}
                onChange={setEmail}
                isRequired
                maxLength={254}
                isDisabled={pending || !account || account.login === null}
            />
            <Input
                type="password"
                aria-label="Current password"
                placeholder="Current password"
                className={styles.compactField}
                autoComplete="current-password"
                value={password}
                onChange={setPassword}
                isRequired
                maxLength={256}
                isDisabled={pending || !account || account.login === null}
            />
            <Button type="submit" isPending={pending} isDisabled={!account || account.login === null}>
                {sent ? 'Resend verification email' : 'Verify email'}
            </Button>
        </form>
    );
}
