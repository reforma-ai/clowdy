import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { useEffect, useRef, useState } from 'react';

import { AuthCard, AuthField, authStyles } from './AuthCard';
import { AuthError, auth, type Session } from './auth';

export type EmailFlow =
    | { kind: 'register' | 'reset' | 'email'; token: string }
    | { kind: 'signup' }
    | { kind: 'recover' };

/** Email links are inspected or consumed only after their bearer has left browser history. */
export function EmailAuth({
    flow,
    close,
    closeHref = '/login',
    signedIn,
    session,
    accountName,
    passwordReset,
}: {
    flow: EmailFlow;
    session?: Session | null;
    close: () => void;
    closeHref?: string;
    signedIn: (session: Session) => Promise<void>;
    accountName?: string;
    passwordReset?: () => Promise<void>;
}) {
    const [code, setCode] = useState('');
    const [email, setEmail] = useState('');
    const [name, setName] = useState('');
    const [password, setPassword] = useState('');
    const [ready, setReady] = useState(flow.kind !== 'register');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [sent, setSent] = useState(false);
    const [done, setDone] = useState(false);
    const busy = useRef(false);
    useEffect(() => {
        if (flow.kind !== 'register') return;
        let active = true;
        void auth<{ email: string }>('register/inspect', { token: flow.token })
            .then(result => {
                if (active) {
                    setEmail(result.email);
                    setReady(true);
                }
            })
            .catch(cause => {
                if (active)
                    setError(
                        cause instanceof AuthError ? cause.message : 'Couldn’t inspect this link. Try opening it again.'
                    );
            });
        return () => {
            active = false;
        };
    }, [flow]);
    const request = flow.kind === 'signup' || flow.kind === 'recover';
    const title = done
        ? 'You’re ready to sign in'
        : sent
          ? 'Check your email'
          : flow.kind === 'signup'
            ? 'Create your account'
            : flow.kind === 'recover'
              ? 'Reset your password'
              : flow.kind === 'register'
                ? 'Finish your account'
                : flow.kind === 'reset'
                  ? 'Choose a new password'
                  : 'Confirm your email';
    return (
        <AuthCard
            title={title}
            caption={
                <>
                    {flow.kind === 'signup'
                        ? 'Already have an account?'
                        : flow.kind === 'recover'
                          ? 'Remember your password?'
                          : ''}{' '}
                    <a
                        href={closeHref}
                        className={authStyles.link}
                        onClick={event => {
                            if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                                return;
                            event.preventDefault();
                            if (!pending) close();
                        }}
                    >
                        Back to sign in
                    </a>
                </>
            }
        >
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {sent && flow.kind !== 'signup' && (
                <Text role="status">
                    If this address is eligible, an email is on its way. A new email can take a minute.
                </Text>
            )}
            {done && (
                <Text role="status">
                    {flow.kind === 'reset'
                        ? 'Your password was saved and existing sign-ins ended'
                        : 'Your email was confirmed'}
                </Text>
            )}
            {!done && flow.kind === 'email' && accountName && (
                <Text>
                    Confirm this change for <strong>{accountName}</strong>
                </Text>
            )}
            {!done && (
                <form
                    className={authStyles.form}
                    onSubmit={event => {
                        event.preventDefault();
                        if (busy.current) return;
                        busy.current = true;
                        setPending(true);
                        setError('');
                        void (async () => {
                            if (flow.kind === 'signup') {
                                if (sent) {
                                    await signedIn(await auth<Session>('register/verify', { code }));
                                } else {
                                    await auth('register/start', { email, name, password });
                                    setSent(true);
                                }
                            } else if (flow.kind === 'recover') {
                                await auth('recover', { email });
                                setSent(true);
                            } else if (flow.kind === 'register') {
                                await auth('register/complete', { token: flow.token, name, password });
                                // Completion consumed the link even if automatic sign-in fails.
                                setDone(true);
                                await signedIn(await auth<Session>('login', { login: email, password }));
                            } else {
                                if (flow.kind === 'email' && !session) throw new AuthError(401);
                                await auth(
                                    flow.kind === 'reset' ? 'reset' : 'email/confirm',
                                    {
                                        token: flow.token,
                                        ...(flow.kind === 'reset' ? { password } : {}),
                                    },
                                    flow.kind === 'email' ? session?.csrf : undefined
                                );
                                setDone(true);
                                if (flow.kind === 'reset') await passwordReset?.();
                            }
                        })()
                            .catch(cause =>
                                setError(
                                    cause instanceof AuthError
                                        ? cause.message
                                        : 'Couldn’t reach the backend. Try again.'
                                )
                            )
                            .finally(() => {
                                busy.current = false;
                                setPending(false);
                                setPassword('');
                            });
                    }}
                >
                    {request && !(flow.kind === 'signup' && sent) && (
                        <AuthField
                            type="email"
                            label="Email"
                            value={email}
                            onChange={setEmail}
                            isRequired
                            maxLength={254}
                            autoComplete="email"
                            isDisabled={pending}
                        />
                    )}
                    {(flow.kind === 'register' || (flow.kind === 'signup' && !sent)) && (
                        <>
                            <Text>{email}</Text>
                            <AuthField
                                type="text"
                                label="Name"
                                value={name}
                                onChange={setName}
                                isRequired
                                maxLength={200}
                                autoComplete="name"
                                isDisabled={pending || !ready}
                            />
                        </>
                    )}
                    {(flow.kind === 'register' || flow.kind === 'reset' || (flow.kind === 'signup' && !sent)) && (
                        <AuthField
                            type="password"
                            label="New password"
                            description="12 to 256 characters"
                            value={password}
                            onChange={setPassword}
                            isRequired
                            minLength={12}
                            maxLength={256}
                            autoComplete="new-password"
                            isDisabled={pending || !ready}
                        />
                    )}
                    {flow.kind === 'signup' && sent && (
                        <>
                            <Text>{`Enter the 6-digit code we sent to ${email}`}</Text>
                            <AuthField
                                type="text"
                                label="Confirmation code"
                                value={code}
                                onChange={setCode}
                                autoComplete="one-time-code"
                                minLength={6}
                                maxLength={6}
                                isRequired
                                isDisabled={pending}
                            />
                        </>
                    )}
                    <Button size="lg" type="submit" color="primary" fullWidth isPending={pending} isDisabled={!ready}>
                        {flow.kind === 'signup'
                            ? sent
                                ? 'Verify'
                                : 'Create account'
                            : sent
                              ? 'Resend email'
                              : request
                                ? 'Send email'
                                : flow.kind === 'register'
                                  ? 'Create account'
                                  : flow.kind === 'reset'
                                    ? 'Save password'
                                    : 'Confirm email'}
                    </Button>
                    {flow.kind === 'signup' && sent && (
                        <>
                            <Button
                                isDisabled={pending}
                                onPress={() => {
                                    if (busy.current) return;
                                    busy.current = true;
                                    setPending(true);
                                    setError('');
                                    void auth('register/resend', {})
                                        .then(() => setCode(''))
                                        .catch(cause =>
                                            setError(
                                                cause instanceof AuthError ? cause.message : 'Couldn’t send a new code'
                                            )
                                        )
                                        .finally(() => {
                                            busy.current = false;
                                            setPending(false);
                                        });
                                }}
                            >
                                Send a new code
                            </Button>
                            <Button
                                isDisabled={pending}
                                onPress={() => {
                                    setSent(false);
                                    setCode('');
                                    setError('');
                                }}
                            >
                                Back to sign up
                            </Button>
                        </>
                    )}
                </form>
            )}
        </AuthCard>
    );
}
