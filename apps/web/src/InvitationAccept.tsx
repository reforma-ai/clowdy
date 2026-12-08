import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { type ReactNode, useEffect, useState } from 'react';

import { AuthCard, AuthField, authStyles } from './AuthCard';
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
            Dismiss invitation
        </Button>
    );
    if (unavailable)
        return (
            <AuthCard title="Invitation unavailable">
                <Text role="alert">This invitation has expired, was withdrawn or was already used</Text>
                <Text color="secondary">Ask the person who invited you for a new link</Text>
                <div className={authStyles.actions}>{dismissButton}</div>
            </AuthCard>
        );
    if (!invitation)
        return (
            <AuthCard title="Invitation">
                <Text role="status" color="secondary">
                    Checking the invitation…
                </Text>
            </AuthCard>
        );
    const organization = invitation.organization.name;
    return (
        <AuthCard title={`Join ${organization}`}>
            <dl className={authStyles.facts}>
                <Text as="dt" color="secondary">
                    Role
                </Text>
                <Text as="dd">{invitation.role === 'admin' ? 'Administrator' : 'Member'}</Text>
                <Text as="dt" color="secondary">
                    Spaces
                </Text>
                <Text as="dd">
                    {invitation.spaceAccess === 'all'
                        ? 'All Spaces, including new ones'
                        : invitation.spaces.map(space => space.name).join(', ') || 'None yet'}
                </Text>
                {session && (
                    <>
                        <Text as="dt" color="secondary">
                            Account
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
                                        throw new AuthError(
                                            0,
                                            `This account is already in ${organization}, or the invitation is no longer valid`
                                        );
                                    throw cause;
                                }
                                accepted(organization);
                                await refresh();
                            })
                        }
                    >
                        Accept invitation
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
                            ? 'Account created and invitation accepted. Sign in to continue.'
                            : register
                              ? 'Create an account on this backend'
                              : 'Sign in to accept, or create an account if you don’t have one here'}
                    </Text>
                    {register && (
                        <AuthField
                            type="text"
                            label="Name"
                            description="How others in the Organization see you"
                            value={name}
                            onChange={setName}
                            isRequired
                            maxLength={200}
                            isDisabled={pending}
                        />
                    )}
                    <AuthField
                        type="text"
                        label="Login"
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
                        label="Password"
                        description={register ? '12 to 256 characters' : undefined}
                        value={password}
                        onChange={setPassword}
                        isRequired
                        minLength={12}
                        maxLength={256}
                        autoComplete={register ? 'new-password' : 'current-password'}
                        isDisabled={pending}
                    />
                    <div className={authStyles.actions}>
                        <Button type="submit" color="primary" fullWidth isPending={pending}>
                            {register ? 'Create account and join' : 'Sign in'}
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
                                {register ? 'Use existing account' : 'Create an account'}
                            </Button>
                        )}
                        {dismissButton}
                    </div>
                </form>
            )}
        </AuthCard>
    );
}
