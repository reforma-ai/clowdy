import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useEffect, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { type LinkResult, linkProjectToBackend, readSpaceChoices } from './backendActions';
import { connectionName } from './backendsView';

import type { BackendSpace, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

const NEW_SPACE = '__new';

export interface SpaceBackendDialogProps {
    store: Backends;
    projectId: string;
    /** The local Space's name: the default name of a Space made on the backend. */
    projectName: string;
}

/** Opens the form that points a Space at a backend and one of the backend's Spaces. */
export function openSpaceBackendDialog(props: SpaceBackendDialogProps): void {
    openFormDialog({ width: 480, ariaLabel: 'Change backend', component: <SpaceBackendForm {...props} /> });
}

/** What the backend offers for the chosen connection: its Spaces and teams, read when the choice changes. */
function useChoices(store: Backends, connection: BackendConnection | undefined) {
    const [state, setState] = useState<{
        spaces: BackendSpace[];
        teams: BackendTeam[];
        error?: string;
        loading: boolean;
    }>({
        spaces: [],
        teams: [],
        loading: false,
    });

    useEffect(() => {
        if (!connection) return;

        let current = true;

        setState({ spaces: [], teams: [], loading: true });
        readSpaceChoices(store, connection).then(
            choices => current && setState({ ...choices, loading: false }),
            error => current && setState({ spaces: [], teams: [], loading: false, error: reasonOf(error) })
        );

        return () => {
            current = false;
        };
    }, [store, connection]);

    return state;
}

function SpaceBackendForm({ store, projectId, projectName }: SpaceBackendDialogProps) {
    const { modal } = useModalContext();
    const connections = store.connected;
    const [connectionId, setConnectionId] = useState<string | undefined>(connections[0]?.id);
    const connection = connections.find(candidate => candidate.id === connectionId);
    const { spaces, teams, error, loading } = useChoices(store, connection);
    const [spaceKey, setSpaceKey] = useState<string>();
    const [teamId, setTeamId] = useState<string>();
    const [name, setName] = useState(projectName);
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);
    const creating = spaceKey === NEW_SPACE;
    const team = teamId ?? teams[0]?.id;
    const spaceItems = [
        ...spaces.map(space => ({ id: space.id, label: space.name })),
        { id: NEW_SPACE, label: 'New Space' },
    ];

    const submit = async () => {
        if (isPending || !connection) return;

        if (!spaceKey) {
            setFailure('Choose a Space');
            return;
        }

        if (creating && (!team || !name.trim())) {
            setFailure(
                team ? 'Enter a name for the Space' : 'You are not in a team yet, so there is no team to create it in'
            );
            return;
        }

        setIsPending(true);
        setFailure('');

        const result: LinkResult = await linkProjectToBackend(store, projectId, {
            connection,
            space: creating ? { create: { teamId: team!, name: name.trim() } } : { id: spaceKey },
        });

        if (result.ok) {
            toast.success({ message: `Now using ${connectionName(connection)}` });
            modal.cancel();
            return;
        }

        setFailure(result.message);
        setIsPending(false);
    };

    return (
        <DialogLayout
            className={styles.form}
            title="Change backend"
            description="Tasks of this Space will live on the backend you choose"
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="primary" fullWidth isPending={isPending} isDisabled={!connection}>
                    Use this backend
                </Button>
            }
        >
            {connections.length === 0 ? (
                <Text variant="sm" color="secondary">
                    Connect a backend in Settings &gt; Backends first
                </Text>
            ) : (
                <>
                    <FormField layout="vertical">
                        <FormField.Label>Backend</FormField.Label>
                        <Select
                            aria-label="Backend"
                            items={connections.map(item => ({ id: item.id, label: connectionName(item) }))}
                            selectedKey={connectionId}
                            onSelectionChange={(key: unknown) => {
                                if (typeof key !== 'string') return;

                                setConnectionId(key);
                                setSpaceKey(undefined);
                                setTeamId(undefined);
                                setFailure('');
                            }}
                        >
                            {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                        </Select>
                    </FormField>
                    <FormField layout="vertical">
                        <FormField.Label>Space</FormField.Label>
                        <Select
                            aria-label="Backend Space"
                            items={spaceItems}
                            selectedKey={spaceKey}
                            isDisabled={loading || error !== undefined}
                            placeholder={loading ? 'Loading…' : 'Choose a Space'}
                            onSelectionChange={(key: unknown) => {
                                if (typeof key === 'string') setSpaceKey(key);
                                setFailure('');
                            }}
                        >
                            {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                        </Select>
                    </FormField>
                    {creating && (
                        <>
                            <FormField layout="vertical">
                                <FormField.Label>Team</FormField.Label>
                                <Select
                                    aria-label="Team"
                                    items={teams.map(item => ({ id: item.id, label: item.name }))}
                                    selectedKey={team}
                                    onSelectionChange={(key: unknown) => {
                                        if (typeof key === 'string') setTeamId(key);
                                    }}
                                >
                                    {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                                </Select>
                            </FormField>
                            <FormField layout="vertical">
                                <FormField.Label>Name</FormField.Label>
                                <Input type="text" aria-label="Space name" value={name} onChange={setName} />
                            </FormField>
                        </>
                    )}
                    {error && (
                        <Text variant="sm" color="danger" role="alert">
                            {`Couldn't read the backend: ${error}`}
                        </Text>
                    )}
                </>
            )}
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}
