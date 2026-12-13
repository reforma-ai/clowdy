import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

import { AuthCard, AuthField, authStyles, AuthButton as Button } from './AuthCard';
import { AuthError, auth, type Session } from './auth';

export type EmailFlow = { kind: 'register' | 'reset' | 'email'; token: string } | { kind: 'recover' };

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
                        cause instanceof AuthError
                            ? cause.message
                            : m.web_couldn_t_inspect_this_link_try_opening_it_again()
                    );
            });
        return () => {
            active = false;
        };
    }, [flow]);
    const request = flow.kind === 'recover';
    const title = done
        ? m.web_you_re_ready_to_sign_in()
        : sent
          ? m.web_check_your_email()
          : flow.kind === 'recover'
            ? m.web_reset_your_password()
            : flow.kind === 'register'
              ? m.web_finish_your_account()
              : flow.kind === 'reset'
                ? m.web_choose_a_new_password()
                : m.web_confirm_your_email();
    return (
        <AuthCard
            title={title}
            caption={
                <>
                    {flow.kind === 'recover' ? m.web_remember_your_password() : ''}{' '}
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
                        {m.web_back_to_sign_in()}
                    </a>
                </>
            }
        >
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {sent && (
                <Text role="status">
                    {m.web_if_this_address_is_eligible_an_email_is_on_its_way_a_new_email_can_take_a_minute()}
                </Text>
            )}
            {done && (
                <Text role="status">
                    {flow.kind === 'reset'
                        ? m.web_your_password_was_saved_and_existing_sign_ins_ended()
                        : m.web_your_email_was_confirmed()}
                </Text>
            )}
            {!done && flow.kind === 'email' && accountName && (
                <Text>
                    {m.web_confirm_this_change_for()} <strong>{accountName}</strong>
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
                            if (flow.kind === 'recover') {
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
                                        : m.web_couldn_t_reach_the_backend_try_again()
                                )
                            )
                            .finally(() => {
                                busy.current = false;
                                setPending(false);
                                setPassword('');
                            });
                    }}
                >
                    {request && (
                        <AuthField
                            type="email"
                            label={m.web_email()}
                            value={email}
                            onChange={setEmail}
                            isRequired
                            maxLength={254}
                            autoComplete="email"
                            isDisabled={pending}
                        />
                    )}
                    {flow.kind === 'register' && (
                        <>
                            <Text>{email}</Text>
                            <AuthField
                                type="text"
                                label={m.web_name()}
                                value={name}
                                onChange={setName}
                                isRequired
                                maxLength={200}
                                autoComplete="name"
                                isDisabled={pending || !ready}
                            />
                        </>
                    )}
                    {(flow.kind === 'register' || flow.kind === 'reset') && (
                        <AuthField
                            type="password"
                            label={m.web_new_password()}
                            description={m.web_6_to_256_characters()}
                            value={password}
                            onChange={setPassword}
                            isRequired
                            minLength={6}
                            maxLength={256}
                            autoComplete="new-password"
                            isDisabled={pending || !ready}
                        />
                    )}
                    <Button size="lg" type="submit" color="primary" fullWidth isPending={pending} isDisabled={!ready}>
                        {sent
                            ? m.web_resend_email()
                            : request
                              ? m.web_send_email()
                              : flow.kind === 'register'
                                ? m.web_create_account()
                                : flow.kind === 'reset'
                                  ? m.web_save_password()
                                  : m.web_confirm_email()}
                    </Button>
                </form>
            )}
        </AuthCard>
    );
}
