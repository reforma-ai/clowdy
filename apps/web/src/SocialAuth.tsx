import { Button } from '@clowdy/components/Button';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { useEffect, useRef, useState } from 'react';

import github from '../../../packages/icons/src/logo/github.svg';
import google from '../../../packages/icons/src/logo/google..svg';
import { authStyles } from './AuthCard';
import { AuthError, auth, type Session } from './auth';
import { administrationTarget } from './navigation';

import type { BackendAccountSignIn, BackendSocialProviderId } from '@clowdy/protocol';

const names = { google: 'Google', github: 'GitHub' };
export function socialErrorMessage(code: string, provider: string | null | undefined) {
    const name = provider === 'google' || provider === 'github' ? names[provider] : 'provider';
    const messages: Record<string, string> = {
        expired: 'This sign-in expired. Try again',
        cancelled: `Sign-in with ${name} was cancelled`,
        failed: `Couldn’t sign in with ${name}. Try again`,
        no_account: `No account is connected to this ${name} account. Create an account or sign in another way`,
        email_taken: `An account already uses this email. Sign in to it, then connect ${name} from your account`,
        email_unverified: `Your ${name} account has no verified email`,
        registration_closed: 'This server doesn’t create new accounts',
        denied: 'This account is disabled',
        identity_taken: `This ${name} account is connected to another account`,
        already_linked: `Your account is already connected to another ${name} account`,
        session_ended: 'You were signed out. Sign in and try again',
    };
    return Object.hasOwn(messages, code) ? messages[code]! : messages.failed!;
}
export function SocialButtons({
    providers,
    returnTo,
    intent,
    desktop,
    pending,
    start,
}: {
    providers: BackendSocialProviderId[];
    returnTo?: string;
    intent: 'sign-in' | 'register';
    desktop: { id: string; state: string } | null;
    pending: boolean;
    start: (action: () => Promise<void>) => void;
}) {
    return (
        <div className={authStyles.social}>
            {providers.map(provider => (
                <Button
                    key={provider}
                    size="lg"
                    variant="bordered"
                    color="secondary"
                    fullWidth
                    isDisabled={pending}
                    onPress={() =>
                        start(async () => {
                            const result = await auth<{ url: string }>('social/start', {
                                provider,
                                intent,
                                ...(desktop ? { desktop } : {}),
                            });
                            window.sessionStorage.setItem(
                                'clowdy-auth-return',
                                administrationTarget(window.location.pathname, window.location.search) ??
                                    '/organizations'
                            );
                            window.location.assign(result.url);
                        })
                    }
                >
                    <img
                        data-provider={provider}
                        className={authStyles.providerIcon}
                        src={provider === 'google' ? google : github}
                        alt=""
                    />
                    {intent === 'register' ? 'Sign up' : 'Continue'} with {names[provider]}
                </Button>
            ))}
        </div>
    );
}
export function AccountSocial({ session, providers }: { session: Session; providers: BackendSocialProviderId[] }) {
    const [data, setData] = useState<BackendAccountSignIn>();
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const busy = useRef(false);
    useEffect(() => {
        let active = true;
        void auth<BackendAccountSignIn>('social/identities')
            .then(result => {
                if (active) setData(result);
            })
            .catch(cause => {
                if (active) setError(cause instanceof AuthError ? cause.message : 'Couldn’t load sign-in methods');
            });
        return () => {
            active = false;
        };
    }, [session.userId]);
    async function run(action: () => Promise<void>) {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setError('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof AuthError ? cause.message : 'Couldn’t update sign-in methods');
        } finally {
            busy.current = false;
            setPending(false);
        }
    }
    const connected = data?.identities ?? [];
    return (
        <SettingsLayout.Section title="Sign-in methods">
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {!data && !error && <Text role="status">Loading sign-in methods…</Text>}
            {data && (
                <>
                    <Text>{data.password ? 'Password available' : 'No password set'}</Text>
                    {!data.password && (
                        <Text>Use password recovery to set a password when email recovery is available</Text>
                    )}
                    <GridList aria-label="Connected accounts" selectionMode="none" items={connected}>
                        {identity => {
                            const last =
                                !data.password &&
                                !connected.some(
                                    other => other.provider !== identity.provider && providers.includes(other.provider)
                                );
                            return (
                                <GridListItem id={identity.provider} textValue={names[identity.provider]}>
                                    <SettingsLayout.Row
                                        title={names[identity.provider]}
                                        description={identity.email ?? 'Connected'}
                                    >
                                        <ConfirmButton
                                            size="sm"
                                            variant="bordered"
                                            confirmLabel="Disconnect"
                                            isDisabled={pending || last}
                                            disabledReason={
                                                last
                                                    ? 'Keep another way to sign in before you disconnect this account'
                                                    : undefined
                                            }
                                            onConfirm={() =>
                                                run(async () => {
                                                    await auth(
                                                        'social/unlink',
                                                        { provider: identity.provider },
                                                        session.csrf
                                                    );
                                                    setData(await auth<BackendAccountSignIn>('social/identities'));
                                                })
                                            }
                                        >
                                            Disconnect {names[identity.provider]}
                                        </ConfirmButton>
                                    </SettingsLayout.Row>
                                </GridListItem>
                            );
                        }}
                    </GridList>
                    {providers
                        .filter(provider => !connected.some(identity => identity.provider === provider))
                        .map(provider => (
                            <Button
                                key={provider}
                                isDisabled={pending}
                                onPress={() =>
                                    void run(async () => {
                                        const result = await auth<{ url: string }>(
                                            'social/start',
                                            { provider, intent: 'link' },
                                            session.csrf
                                        );
                                        window.sessionStorage.setItem(
                                            'clowdy-auth-return',
                                            administrationTarget(window.location.pathname, window.location.search) ??
                                                '/organizations'
                                        );
                                        window.location.assign(result.url);
                                    })
                                }
                            >
                                Connect {names[provider]}
                            </Button>
                        ))}
                </>
            )}
        </SettingsLayout.Section>
    );
}
