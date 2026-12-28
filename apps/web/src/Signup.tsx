import { CodeInput } from '@clowdy/components/CodeInput';
import { Input, PasswordInput } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { useEffect, useRef, useState } from 'react';

import { AuthCard, authStyles, AuthButton as Button } from './AuthCard';
import { AuthError, auth, type Session } from './auth';

import type { MouseEvent, ReactNode } from 'react';

const CODE_LENGTH = 6;
const EMAIL = /^\S+@\S+\.\S+$/;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 256;

const failure = (cause: unknown, fallback: string) => (cause instanceof AuthError ? cause.message : fallback);

/**
 * The backend keeps a display name on every account. Signup asks only for an email and a password, so the
 * account starts with the address's local part; the person can rename it later.
 */
export function initialName(email: string) {
    return (email.split('@')[0] || email).slice(0, 200);
}

function validateEmail(value: string) {
    if (!value) return m.web_email_is_required();
    if (value.length > 254 || !EMAIL.test(value)) return m.web_enter_a_valid_email_address();
    return undefined;
}

function validatePassword(value: string) {
    if (!value) return m.web_password_is_required();
    if (value.length < PASSWORD_MIN) return m.web_password_min({ count: PASSWORD_MIN });
    if (value.length > PASSWORD_MAX) return m.web_password_max({ count: PASSWORD_MAX });
    return undefined;
}

/** Follows a plain click in the page; a modified click keeps the browser's own handling. */
function inPage(action: () => void) {
    return (event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        action();
    };
}

function Field({ error, errorId, children }: { error?: string; errorId?: string; children: ReactNode }) {
    return (
        <div className={cn(authStyles.field, error && authStyles.fieldWithError)}>
            {children}
            {error && (
                <p id={errorId} className={authStyles.fieldError}>
                    {error}
                </p>
            )}
        </div>
    );
}

/**
 * Email signup in two steps, as in Reforma: the email and the password send a code; the code creates the account
 * and starts its session. The provider buttons sit above the form when the backend offers them.
 */
export function Signup({
    registration,
    socialButtons,
    loginHref,
    error: outerError,
    toLogin,
    signedIn,
    invitation,
}: {
    invitation?: { token: string; email: string };
    /** Email and password signup is open. */
    registration: boolean;
    /** The provider buttons, when the backend registers through providers. */
    socialButtons?: ReactNode;
    loginHref: string;
    /** An error the page already holds, such as a failed provider start. */
    error?: ReactNode;
    toLogin: () => void;
    signedIn: (session: Session) => Promise<void>;
}) {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const [codeSentTo, setCodeSentTo] = useState<string | null>(null);
    const busy = useRef(false);

    if (codeSentTo)
        return (
            <EmailCode
                email={codeSentTo}
                invitationToken={invitation?.token}
                toLogin={invitation ? toLogin : undefined}
                signedIn={signedIn}
                back={message => {
                    setCodeSentTo(null);
                    setError(message ?? '');
                }}
            />
        );

    return (
        <AuthCard
            title={m.web_create_an_account()}
            caption={
                <>
                    {m.web_already_have_an_account()}{' '}
                    <a
                        href={loginHref}
                        className={authStyles.captionLink}
                        onClick={inPage(() => !pending && toLogin())}
                    >
                        {m.web_sign_in()}
                    </a>
                </>
            }
        >
            {outerError}
            {error && (
                <p role="alert" className={authStyles.formError}>
                    {error}
                </p>
            )}
            {socialButtons}
            {socialButtons && registration && <div className={authStyles.divider}>{m.web_or()}</div>}
            {registration && (
                <form
                    className={authStyles.form}
                    noValidate
                    onSubmit={event => {
                        event.preventDefault();
                        if (busy.current) return;
                        const address = invitation?.email ?? email.trim();
                        const secret = password;
                        const invalid = { email: validateEmail(address), password: validatePassword(secret) };
                        if (invalid.email || invalid.password) {
                            setErrors(invalid);
                            return;
                        }
                        busy.current = true;
                        setPending(true);
                        setError('');
                        void auth('register/start', {
                            email: address,
                            name: initialName(address),
                            password: secret,
                            invitationToken: invitation?.token,
                        })
                            .then(() => setCodeSentTo(address))
                            .catch(cause => setError(failure(cause, m.web_couldn_t_reach_the_backend_try_again())))
                            .finally(() => {
                                busy.current = false;
                                setPending(false);
                            });
                    }}
                >
                    <Field error={errors.email} errorId="signup-email-error">
                        <Input
                            type="email"
                            name="email"
                            aria-label={m.web_email_address()}
                            aria-describedby={errors.email ? 'signup-email-error' : undefined}
                            placeholder={m.web_email_address()}
                            autoComplete="email"
                            size="lg"
                            variant="bordered"
                            value={invitation?.email ?? email}
                            isReadOnly={!!invitation}
                            onChange={value => {
                                setEmail(value);
                                setErrors({});
                                setError('');
                            }}
                            isInvalid={!!errors.email}
                        />
                    </Field>
                    <Field error={errors.password} errorId="signup-password-error">
                        <PasswordInput
                            name="password"
                            aria-label={m.web_password()}
                            aria-describedby={errors.password ? 'signup-password-error' : undefined}
                            placeholder={m.web_password()}
                            autoComplete="new-password"
                            size="lg"
                            variant="bordered"
                            value={password}
                            onChange={value => {
                                setPassword(value);
                                setErrors({});
                                setError('');
                            }}
                            isInvalid={!!errors.password}
                        />
                    </Field>
                    <Button
                        type="submit"
                        size="lg"
                        variant="filled"
                        color="primary"
                        fullWidth
                        isPending={pending}
                        isDisabled={pending}
                        spinnerPlacement="end"
                    >
                        {pending ? m.web_signing_up() : m.web_sign_up()}
                    </Button>
                </form>
            )}
        </AuthCard>
    );
}

/** The second step: the mailed code creates the account. A full code submits itself. */
function EmailCode({
    email,
    invitationToken,
    toLogin,
    signedIn,
    back,
}: {
    email: string;
    invitationToken?: string;
    toLogin?: () => void;
    signedIn: (session: Session) => Promise<void>;
    /** Back to the form; `message` says why when the pending signup ended. */
    back: (message?: string) => void;
}) {
    const [code, setCode] = useState('');
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [pending, setPending] = useState(false);
    const [resending, setResending] = useState(false);
    const busy = useRef(false);
    // A code that passes after the person went back must not sign them in.
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const verify = (digits: string) => {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setError('');
        setNotice('');
        void auth<Session>('register/verify', { code: digits, invitationToken })
            .then(session => (mounted.current ? signedIn(session) : undefined))
            .catch(cause => {
                if (!mounted.current) return;
                setCode('');
                // No pending signup left in this browser: start again from the form.
                if (cause instanceof AuthError && cause.status === 409) back(m.web_this_signup_expired_sign_up_again());
                else setError(failure(cause, m.web_couldn_t_verify_the_code_try_again()));
            })
            .finally(() => {
                busy.current = false;
                if (mounted.current) setPending(false);
            });
    };

    const resend = () => {
        if (busy.current) return;
        busy.current = true;
        setResending(true);
        setError('');
        setNotice('');
        void auth('register/resend', { invitationToken })
            .then(() => {
                if (!mounted.current) return;
                setCode('');
                setNotice(m.web_code_sent({ email }));
            })
            .catch(cause => mounted.current && setError(failure(cause, m.web_couldn_t_send_a_new_code())))
            .finally(() => {
                busy.current = false;
                if (mounted.current) setResending(false);
            });
    };

    return (
        <AuthCard title={m.web_check_your_email()} caption={m.web_code_prompt({ count: CODE_LENGTH, email })}>
            <form
                className={authStyles.form}
                noValidate
                onSubmit={event => {
                    event.preventDefault();
                    if (code.length === CODE_LENGTH) verify(code);
                }}
            >
                <Field error={error} errorId="signup-code-error">
                    <CodeInput
                        name="code"
                        aria-label={m.web_confirmation_code()}
                        aria-describedby={error ? 'signup-code-error' : undefined}
                        length={CODE_LENGTH}
                        autoFocus
                        value={code}
                        isInvalid={!!error}
                        isReadOnly={pending || resending}
                        onChange={digits => {
                            setCode(digits);
                            setError('');
                            if (digits.length === CODE_LENGTH) verify(digits);
                        }}
                    />
                </Field>
                <Button
                    type="submit"
                    size="lg"
                    variant="filled"
                    color="primary"
                    fullWidth
                    isPending={pending}
                    isDisabled={pending || code.length < CODE_LENGTH}
                    spinnerPlacement="end"
                >
                    {pending ? m.web_verifying() : m.web_verify()}
                </Button>
            </form>
            {notice && (
                <Text role="status" color="secondary">
                    {notice}
                </Text>
            )}
            <div className={authStyles.caption}>
                {m.web_didn_t_get_it()}{' '}
                <button type="button" className={authStyles.captionLink} onClick={resend}>
                    {m.web_send_a_new_code()}
                </button>
            </div>
            {/* Ignored while a code is checking: a passing one would sign in after the person chose to leave. */}
            <div className={authStyles.caption}>
                <button type="button" className={authStyles.captionLink} onClick={() => !pending && back()}>
                    {m.web_back_to_sign_up()}
                </button>
            </div>
            {toLogin && (
                <div className={authStyles.caption}>
                    {m.web_already_have_an_account()}{' '}
                    <button type="button" className={authStyles.captionLink} disabled={pending} onClick={toLogin}>
                        {m.web_sign_in()}
                    </button>
                </div>
            )}
        </AuthCard>
    );
}
