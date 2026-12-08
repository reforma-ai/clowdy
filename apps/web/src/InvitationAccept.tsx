import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Input } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import { useEffect, useState } from 'react';

import { auth, type Session } from './auth';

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
    pending,
    run,
    refresh,
    accepted,
    dismiss,
}: {
    token: string;
    session: Session | null;
    pending: boolean;
    run: (action: () => Promise<void>) => Promise<void>;
    refresh: () => Promise<void>;
    accepted: () => void;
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
    return (
        <Card variant="filled" padding="lg" gap="md">
            <Text as="h2" variant="heading-5">
                Join an Organization
            </Text>
            {unavailable ? (
                <Text role="alert">Invitation unavailable or expired</Text>
            ) : !invitation ? (
                <Text role="status">Checking invitation…</Text>
            ) : (
                <>
                    <Text>
                        Organization: {invitation.organization.name} ({invitation.organization.id})
                    </Text>
                    <Text>Role: {invitation.role === 'admin' ? 'Administrator' : 'Member'}</Text>
                    <Text>
                        {invitation.spaceAccess === 'all'
                            ? 'All Spaces, including future Spaces'
                            : `Selected Spaces: ${invitation.spaces.map(space => space.name).join(', ') || 'None'}`}
                    </Text>
                    {session ? (
                        <>
                            <Text>Accept as account {session.userId}</Text>
                            <Button
                                color="primary"
                                isDisabled={pending}
                                onPress={() =>
                                    void run(async () => {
                                        await auth('invitations/accept', { token }, session.csrf);
                                        accepted();
                                        await refresh();
                                    })
                                }
                            >
                                Accept invitation
                            </Button>
                        </>
                    ) : (
                        <form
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
                                            if (created) accepted();
                                        }
                                    } finally {
                                        setPassword('');
                                    }
                                });
                            }}
                        >
                            <Box gap="md">
                                <Text>
                                    {created
                                        ? 'Account created and Organization joined. Sign in to continue.'
                                        : register
                                          ? 'Create your individual backend account'
                                          : 'Sign in with your existing backend account to accept'}
                                </Text>
                                {register && (
                                    <Input
                                        type="text"
                                        aria-label="Name"
                                        placeholder="Name"
                                        value={name}
                                        onChange={setName}
                                        isRequired
                                        maxLength={200}
                                        isDisabled={pending}
                                    />
                                )}
                                <Input
                                    type="text"
                                    aria-label="Login"
                                    placeholder="Login"
                                    value={login}
                                    onChange={setLogin}
                                    isRequired
                                    minLength={3}
                                    maxLength={64}
                                    autoComplete="username"
                                    isDisabled={pending}
                                />
                                <Input
                                    type="password"
                                    aria-label="Password"
                                    placeholder="Password (12–256 characters)"
                                    value={password}
                                    onChange={setPassword}
                                    isRequired
                                    minLength={12}
                                    maxLength={256}
                                    autoComplete={register ? 'new-password' : 'current-password'}
                                    isDisabled={pending}
                                />
                                <Button type="submit" color="primary" isDisabled={pending}>
                                    {register ? 'Create account and join' : 'Sign in'}
                                </Button>
                                {!created && (
                                    <Button
                                        isDisabled={pending}
                                        onPress={() => {
                                            setRegister(!register);
                                            setPassword('');
                                        }}
                                    >
                                        {register ? 'Use existing account' : 'Create an account'}
                                    </Button>
                                )}
                            </Box>
                        </form>
                    )}
                </>
            )}
            <Button isDisabled={pending} onPress={dismiss}>
                Dismiss invitation
            </Button>
        </Card>
    );
}
