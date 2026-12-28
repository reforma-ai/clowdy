import * as m from '@clowdy/i18n/messages';

import github from '../../../packages/icons/src/logo/github.svg';
import google from '../../../packages/icons/src/logo/google..svg';
import { authStyles, AuthButton as Button } from './AuthCard';
import { auth, type DesktopRequest, saveDesktopPort } from './auth';
import { administrationTarget } from './navigation';

import type { BackendSocialProviderId } from '@clowdy/protocol';

const names = { google: 'Google', github: 'GitHub' };
export function socialErrorMessage(code: string, provider: string | null | undefined) {
    const name = provider === 'google' || provider === 'github' ? names[provider] : 'provider';
    const messages: Record<string, string> = {
        expired: m.web_this_sign_in_expired_try_again(),
        cancelled: m.web_social_cancelled({ name }),
        failed: m.web_social_failed({ name }),
        no_account: m.web_social_no_account({ name }),
        email_taken: m.web_social_email_taken({ name }),
        email_unverified: m.web_social_email_unverified({ name }),
        registration_closed: m.web_this_server_doesn_t_create_new_accounts(),
        denied: m.web_this_account_is_disabled(),
        identity_taken: m.web_social_identity_taken({ name }),
        already_linked: m.web_social_already_linked({ name }),
        session_ended: m.web_you_were_signed_out_sign_in_and_try_again(),
    };
    return Object.hasOwn(messages, code) ? messages[code]! : messages.failed!;
}
export function SocialButtons({
    providers,
    returnTo,
    intent,
    beforeRedirect,
    desktop,
    pending,
    pendingProvider,
    start,
}: {
    providers: BackendSocialProviderId[];
    returnTo?: string;
    intent: 'sign-in' | 'register';
    beforeRedirect?: () => void;
    desktop: DesktopRequest | null;
    pending: boolean;
    pendingProvider?: BackendSocialProviderId;
    start: (provider: BackendSocialProviderId, action: () => Promise<void>) => void;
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
                    isPending={pendingProvider === provider}
                    isDisabled={pending && pendingProvider !== provider}
                    aria-label={m.web_social_button({
                        action: intent === 'register' ? m.web_sign_up() : m.web_continue(),
                        name: names[provider],
                    })}
                    onPress={() =>
                        start(provider, async () => {
                            const result = await auth<{ url: string }>('social/start', {
                                provider,
                                intent,
                                ...(desktop ? { desktop: { id: desktop.id, state: desktop.state } } : {}),
                            });
                            saveDesktopPort(desktop);
                            window.sessionStorage.setItem(
                                'clowdy-auth-return',
                                administrationTarget(window.location.pathname, window.location.search) ??
                                    '/organizations'
                            );
                            beforeRedirect?.();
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
                    {names[provider]}
                </Button>
            ))}
        </div>
    );
}
