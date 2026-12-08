import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { useEffect, useRef, useState } from 'react';

import { auth, type Session } from '../auth';
import styles from './Administration.module.css';
import { AiProfiles } from './AiProfiles';
import { Policy } from './Policy';

import type { BackendSpace } from '@clowdy/protocol';

export function Spaces({
    teamId,
    spaces,
    admin,
    session,
    open,
    refresh,
}: {
    teamId: string;
    spaces: BackendSpace[];
    admin: boolean;
    session: Session;
    open: (id: string) => void;
    refresh: () => void;
}) {
    const [name, setName] = useState('');
    const [archived, setArchived] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const lock = useRef(false);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);
    async function create() {
        if (!name.trim() || lock.current) return;
        lock.current = true;
        setPending(true);
        setError('');
        try {
            const space = await auth<BackendSpace>('spaces', { teamId, name: name.trim() }, session.csrf);
            if (!alive.current) return;
            open(space.id);
            refresh();
        } catch {
            if (!alive.current) return;
            setError('Couldn’t create the Space. Refresh to check your access');
        } finally {
            lock.current = false;
            if (alive.current) setPending(false);
        }
    }
    const shown = spaces.filter(space => space.teamId === teamId && !!space.archivedAt === archived);
    return (
        <SettingsLayout.Page>
            <SettingsLayout.Section
                title={archived ? 'Archived' : 'Active'}
                description={admin ? undefined : 'The Spaces you can open in this Organization'}
                action={
                    <div className={styles.end}>
                        <Switch isSelected={archived} onChange={setArchived}>
                            Show archived
                        </Switch>
                    </div>
                }
            >
                <SettingsLayout.Card>
                    <div className={styles.list}>
                        <GridList
                            aria-label={archived ? 'Archived Spaces' : 'Spaces'}
                            keyboardNavigationBehavior="tab"
                            renderEmptyState={() => (archived ? 'No archived Spaces' : 'No Spaces yet')}
                        >
                            {shown.map(space => (
                                <GridListItem
                                    key={space.id}
                                    id={space.id}
                                    textValue={space.name}
                                    text={space.name}
                                    onAction={() => open(space.id)}
                                    endAffix={
                                        <Button variant="bordered" size="sm" onPress={() => open(space.id)}>
                                            {admin ? 'Manage' : 'View'}
                                        </Button>
                                    }
                                />
                            ))}
                        </GridList>
                    </div>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {admin && (
                <SettingsLayout.Section
                    title="New Space"
                    description="A shared Space for this Organization. Members open it in Clowdy without a local folder."
                >
                    <SettingsLayout.Card>
                        <SettingsLayout.Block>
                            <form
                                className={styles.inline}
                                onSubmit={event => {
                                    event.preventDefault();
                                    void create();
                                }}
                            >
                                <Input
                                    type="text"
                                    aria-label="New Space name"
                                    placeholder="Space name"
                                    value={name}
                                    onChange={setName}
                                    maxLength={200}
                                    isDisabled={pending}
                                />
                                <Button type="submit" color="primary" isPending={pending} isDisabled={!name.trim()}>
                                    Create Space
                                </Button>
                            </form>
                            {error && (
                                <Text role="alert" color="danger" variant="sm">
                                    {error}
                                </Text>
                            )}
                        </SettingsLayout.Block>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
}

export function SpacePage({
    space,
    admin,
    session,
    refresh,
}: {
    space: BackendSpace;
    admin: boolean;
    session: Session;
    refresh: () => void;
}) {
    const [name, setName] = useState(space.name);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const lock = useRef(false);
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);
    async function update(change: { name?: string; archived?: boolean }) {
        if (lock.current) return;
        lock.current = true;
        setPending(true);
        try {
            await auth('spaces/update', { teamId: space.teamId, spaceId: space.id, ...change }, session.csrf);
            if (alive.current) refresh();
        } catch {
            if (!alive.current) return;
            setError('The Space changed or your access was removed. Refresh before editing');
        } finally {
            lock.current = false;
            if (alive.current) setPending(false);
        }
    }
    const archived = !!space.archivedAt;
    const renamed = name.trim() && name.trim() !== space.name;
    if (error)
        return (
            <div className={styles.state}>
                <Text role="alert" color="danger">
                    {error}
                </Text>
                <div>
                    <Button variant="bordered" size="sm" onPress={refresh}>
                        Refresh access
                    </Button>
                </div>
            </div>
        );
    return (
        <SettingsLayout.Page>
            <SettingsLayout.Section
                title="Space"
                aside={archived ? <Chip tone="neutral">Archived</Chip> : undefined}
                description={archived ? 'History is kept. New work is paused until the Space is restored.' : undefined}
            >
                <SettingsLayout.Card divided>
                    {admin && (
                        <SettingsLayout.Row title="Name" controlWidth="20rem">
                            <form
                                className={styles.inline}
                                onSubmit={event => {
                                    event.preventDefault();
                                    if (renamed) void update({ name: name.trim() });
                                }}
                            >
                                <Input
                                    type="text"
                                    aria-label="Space name"
                                    value={name}
                                    onChange={setName}
                                    maxLength={200}
                                    isDisabled={pending}
                                />
                                <Button type="submit" variant="bordered" isDisabled={pending || !renamed}>
                                    Rename
                                </Button>
                            </form>
                        </SettingsLayout.Row>
                    )}
                    {admin &&
                        (archived ? (
                            <SettingsLayout.Row
                                title="Restore Space"
                                description="Bring it back to Clowdy with its history and access"
                            >
                                <Button
                                    variant="bordered"
                                    size="sm"
                                    isPending={pending}
                                    onPress={() => void update({ archived: false })}
                                >
                                    Restore Space
                                </Button>
                            </SettingsLayout.Row>
                        ) : (
                            <SettingsLayout.Row
                                title="Archive Space"
                                description="Hide it in Clowdy and stop new work. History and access stay, and an administrator can restore it."
                            >
                                <ConfirmButton
                                    variant="bordered"
                                    size="sm"
                                    confirmVariant="filled"
                                    confirmColor="danger"
                                    confirmLabel="Confirm archive"
                                    isDisabled={pending}
                                    onConfirm={() => update({ archived: true })}
                                >
                                    Archive Space
                                </ConfirmButton>
                            </SettingsLayout.Row>
                        ))}
                    <SettingsLayout.Row title="Space ID" description="For the server command line and support">
                        <Text variant="code" className={styles.link}>
                            {space.id}
                        </Text>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            <AiProfiles
                key={space.id}
                spaceId={space.id}
                admin={admin}
                archived={archived}
                session={session}
                refresh={refresh}
            />
            <Policy
                key={`${space.id}:${space.archivedAt}`}
                spaceId={space.id}
                admin={admin}
                archived={archived}
                session={session}
                unavailable={refresh}
            />
        </SettingsLayout.Page>
    );
}
