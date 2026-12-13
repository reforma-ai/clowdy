import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { type ReactNode, useEffect, useState } from 'react';

import { AuthCard, AuthField, authStyles, AuthButton as Button } from './AuthCard';
import { AuthError, auth, type Session } from './auth';

interface Invitation {
    organization: { id: string; name: string };
    role: 'admin' | 'member';
    spaceAccess: 'all' | 'selected';
    spaces: { id: string; name: string }[];
}

/** Invitation secrets stay in component memory after the entry fragment is removed. */
export function InvitationAccept({
    token,
    session,
    accountName,
    pending,
    feedback,
    run,
    refresh,
    accepted,
    dismiss,
}: {
    token: string;
    session: Session | null;
    /** Who accepts when someone is signed in: the account's name, or its ID until the name is known. */
    accountName: string;
    pending: boolean;
    /** The page's errors and notices. */
    feedback: ReactNode;
    run: (action: () => Promise<void>) => Promise<void>;
    refresh: () => Promise<void>;
    /** Called with the Organization's name once the account is a member. */
    accepted: (organization: string) => void;
    dismiss: () => void;
}) {
    const [invitation, setInvitation] = useState<Invitation | null>(null);
    const [unavailable, setUnavailable] = useState(false);
    const [register, setRegister] = useState(false);
    const [created, setCreated] = useState(false);
    const [name, setName] = useState('');
    const [login, setLogin] = useState('');
    const [password, setPassword] = useState('');
    useEffect(() => {
        let active = true;
        void auth<Invitation>('invitations/inspect', { token }).then(
            value => {
                if (active) setInvitation(value);
            },
            () => {
                if (active) setUnavailable(true);
            }
        );
        return () => {
            active = false;
        };
    }, [token]);
    const dismissButton = (
        <Button fullWidth isDisabled={pending} onPress={dismiss}>
            {m.web_dismiss_invitation()}
        </Button>
    );
    if (unavailable)
        return (
            <AuthCard title={m.web_invitation_unavailable()}>
                <Text role="alert">{m.web_this_invitation_has_expired_was_withdrawn_or_was_already_used()}</Text>
                <Text color="secondary">{m.web_ask_the_person_who_invited_you_for_a_new_link()}</Text>
                <div className={authStyles.actions}>{dismissButton}</div>
            </AuthCard>
        );
    if (!invitation)
        return (
            <AuthCard title={m.web_invitation()}>
                <Text role="status" color="secondary">
                    {m.web_checking_the_invitation()}
                </Text>
            </AuthCard>
        );
    const organization = invitation.organization.name;
    return (
        <AuthCard title={m.web_join({ organization })}>
            <dl className={authStyles.facts}>
                <Text as="dt" color="secondary">
                    {m.web_role()}
                </Text>
                <Text as="dd">{invitation.role === 'admin' ? m.web_administrator() : m.web_member()}</Text>
                <Text as="dt" color="secondary">
                    Spaces
                </Text>
                <Text as="dd">
                    {invitation.spaceAccess === 'all'
                        ? m.web_all_spaces_including_new_ones()
                        : invitation.spaces.map(space => space.name).join(', ') || m.web_none_yet()}
                </Text>
                {session && (
                    <>
                        <Text as="dt" color="secondary">
                            {m.web_account()}
                        </Text>
                        <Text as="dd">{accountName}</Text>
                    </>
                )}
            </dl>
            {feedback}
            {session ? (
                <div className={authStyles.actions}>
                    <Button
                        color="primary"
                        fullWidth
                        isPending={pending}
                        onPress={() =>
                            void run(async () => {
                                try {
                                    await auth('invitations/accept', { token }, session.csrf);
                                } catch (cause) {
                                    // 409: the account is already a member, or the invitation was used, withdrawn or expired meanwhile.
                                    if (cause instanceof AuthError && cause.status === 409)
                                        throw new AuthError(0, m.web_invitation_invalid({ organization }));
                                    throw cause;
                                }
                                accepted(organization);
                                await refresh();
                            })
                        }
                    >
                        {m.web_accept_invitation()}
                    </Button>
                    {dismissButton}
                </div>
            ) : (
                <form
                    className={authStyles.form}
                    onSubmit={event => {
                        event.preventDefault();
                        void run(async () => {
                            try {
                                if (register) {
                                    await auth('invitations/register', { token, name, login, password });
                                    setCreated(true);
                                    setRegister(false);
                                } else {
                                    await auth('login', { login, password });
                                    await refresh();
                                    if (created) accepted(organization);
                                }
                            } finally {
                                setPassword('');
                            }
                        });
                    }}
                >
                    <Text>
                        {created
                            ? m.web_account_created_and_invitation_accepted_sign_in_to_continue()
                            : register
                              ? m.web_create_an_account_on_this_backend()
                              : m.web_sign_in_to_accept_or_create_an_account_if_you_don_t_have_one_here()}
                    </Text>
                    {register && (
                        <AuthField
                            type="text"
                            label={m.web_name()}
                            description={m.web_how_others_in_the_organization_see_you()}
                            value={name}
                            onChange={setName}
                            isRequired
                            maxLength={200}
                            isDisabled={pending}
                        />
                    )}
                    <AuthField
                        type="text"
                        label={m.web_login()}
                        value={login}
                        onChange={setLogin}
                        isRequired
                        minLength={3}
                        maxLength={64}
                        autoComplete="username"
                        isDisabled={pending}
                    />
                    <AuthField
                        type="password"
                        label={m.web_password()}
                        description={register ? m.web_6_to_256_characters() : undefined}
                        value={password}
                        onChange={setPassword}
                        isRequired
                        minLength={6}
                        maxLength={256}
                        autoComplete={register ? 'new-password' : 'current-password'}
                        isDisabled={pending}
                    />
                    <div className={authStyles.actions}>
                        <Button type="submit" color="primary" fullWidth isPending={pending}>
                            {register ? m.web_create_account_and_join() : m.web_sign_in()}
                        </Button>
                        {!created && (
                            <Button
                                fullWidth
                                isDisabled={pending}
                                onPress={() => {
                                    setRegister(!register);
                                    setPassword('');
                                }}
                            >
                                {register ? m.web_use_existing_account() : m.web_create_an_account()}
                            </Button>
                        )}
                        {dismissButton}
                    </div>
                </form>
            )}
        </AuthCard>
    );
}
