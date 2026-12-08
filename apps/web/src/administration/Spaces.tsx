import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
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
            setError('Couldn’t create Space. Refresh to check your access');
        } finally {
            lock.current = false;
            if (alive.current) setPending(false);
        }
    }
    return (
        <Box gap="xl">
            {admin && (
                <Box gap="md" className={styles.form}>
                    <Text variant="heading-5">Create shared Space</Text>
                    <Text color="secondary">Create in this Organization without a local folder</Text>
                    <Input
                        type="text"
                        aria-label="New Space name"
                        value={name}
                        onChange={setName}
                        maxLength={200}
                        isDisabled={pending}
                    />
                    <div className={styles.actions}>
                        <Button
                            color="primary"
                            isPending={pending}
                            isDisabled={!name.trim()}
                            onPress={() => void create()}
                        >
                            Create Space
                        </Button>
                    </div>
                    {error && <Text role="alert">{error}</Text>}
                </Box>
            )}
            <Switch isSelected={archived} onChange={setArchived}>
                Show archived Spaces
            </Switch>
            <GridList aria-label="Authorized Spaces" renderEmptyState={() => 'No accessible Spaces'}>
                {spaces
                    .filter(space => space.teamId === teamId && !!space.archivedAt === archived)
                    .map(space => (
                        <GridListItem
                            key={space.id}
                            id={space.id}
                            textValue={space.name}
                            text={space.name}
                            description={`${space.archivedAt ? 'Archived: ' : ''}${space.id}`}
                            onAction={() => open(space.id)}
                        />
                    ))}
            </GridList>
        </Box>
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
    const [confirm, setConfirm] = useState(false);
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
            setError('Space changed or access was revoked. Refresh before editing');
        } finally {
            lock.current = false;
            if (alive.current) setPending(false);
        }
    }
    return (
        <Box gap="xl">
            <Text as="h2" variant="heading-3">
                {space.name}
            </Text>
            <Text variant="sm" color="secondary" className={styles.link}>
                Space ID: {space.id}
            </Text>
            {space.archivedAt && (
                <Text>Archived — history is retained and new work is paused until this Space is restored</Text>
            )}
            {pending && <Text role="status">Updating Space…</Text>}
            {error ? (
                <Box gap="md">
                    <Text role="alert">{error}</Text>
                    <Button onPress={refresh}>Refresh access</Button>
                </Box>
            ) : (
                admin && (
                    <Box gap="md" className={styles.form}>
                        <Input
                            type="text"
                            aria-label="Space name"
                            value={name}
                            onChange={setName}
                            maxLength={200}
                            isDisabled={pending}
                        />
                        <div className={styles.actions}>
                            <Button
                                isDisabled={pending || !name.trim() || name.trim() === space.name}
                                onPress={() => void update({ name: name.trim() })}
                            >
                                Rename Space
                            </Button>
                            <Button
                                isDisabled={pending}
                                onPress={() => (space.archivedAt ? void update({ archived: false }) : setConfirm(true))}
                            >
                                {space.archivedAt ? 'Restore Space' : 'Archive Space'}
                            </Button>
                        </div>
                        {confirm && (
                            <Box gap="md">
                                <Text>
                                    Archive this Space? It will disappear from ordinary navigation and stop accepting
                                    new work. History and access rules are retained, and an Organization admin can
                                    restore it.
                                </Text>
                                <div className={styles.actions}>
                                    <Button
                                        color="danger"
                                        isPending={pending}
                                        onPress={() => void update({ archived: true })}
                                    >
                                        Confirm archive
                                    </Button>
                                    <Button isDisabled={pending} onPress={() => setConfirm(false)}>
                                        Cancel
                                    </Button>
                                </div>
                            </Box>
                        )}
                    </Box>
                )
            )}
            {!error && (
                <AiProfiles
                    key={space.id}
                    spaceId={space.id}
                    admin={admin}
                    archived={!!space.archivedAt}
                    session={session}
                    refresh={refresh}
                />
            )}
            {!error && (
                <Policy
                    key={`${space.id}:${space.archivedAt}`}
                    spaceId={space.id}
                    admin={admin}
                    archived={!!space.archivedAt}
                    session={session}
                    unavailable={refresh}
                />
            )}
        </Box>
    );
}
