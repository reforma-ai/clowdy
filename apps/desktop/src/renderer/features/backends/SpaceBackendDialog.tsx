import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Radio, RadioGroup } from '@clowdy/components/Radio';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { type LinkResult, migrateSpaceToBackend, readSpaceChoices, selectAuthorizedSpace } from './backendActions';
import { connectionName } from './backendsView';

import type { BackendSpace, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

export interface SpaceBackendDialogProps {
    store: Backends;
    projectId: string;
    /** The local Space name supplied by its preferences. */
    projectName: string;
}

/** Opens the form that points a Space at a backend and one of the backend's Spaces. */
export function openSpaceBackendDialog(props: SpaceBackendDialogProps): void {
    openFormDialog({
        width: 480,
        ariaLabel: m.desktop_connections_change_backend(),
        component: <SpaceBackendForm {...props} />,
    });
}

/** What the backend offers for the chosen connection: its Spaces and teams, read when the choice changes. */
function useChoices(store: Backends, connection: BackendConnection | undefined) {
    const [state, setState] = useState<{
        spaces: BackendSpace[];
        teams: BackendTeam[];
        error?: string | Error;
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
            error =>
                current &&
                setState({
                    spaces: [],
                    teams: [],
                    loading: false,
                    error: error instanceof Error ? error : String(error),
                })
        );

        return () => {
            current = false;
        };
    }, [store, connection]);

    return state;
}

function SpaceBackendForm({ store, projectId, projectName }: SpaceBackendDialogProps) {
    const { modal } = useModalContext();
    const currentLink = store.linkOf(projectId);
    const connections = store.connected.filter(
        candidate => candidate.backendId && (!currentLink || candidate.backendId !== currentLink.backendId)
    );
    const defaultConnection = connections[0];
    const [connectionId, setConnectionId] = useState<string | undefined>(defaultConnection?.id);
    const connection = connections.find(candidate => candidate.id === connectionId);
    const { spaces, teams, error, loading } = useChoices(store, connection);
    const [mode, setMode] = useState<'move' | 'existing'>('move');
    const [spaceKey, setSpaceKey] = useState<string>();
    const [teamId, setTeamId] = useState<string>();
    const [failure, setFailure] = useState<() => string>();
    const [isPending, setIsPending] = useState(false);

    const canMove = Boolean(
        currentLink &&
            connection &&
            connection.kind !== 'local' &&
            connection.backendId &&
            connection.backendId !== currentLink.backendId
    );
    const linkedSpaceIds = new Set(
        store.worker.links
            .filter(link => link.projectId !== projectId && link.backendId === connection?.backendId)
            .map(link => link.spaceId)
    );
    const spaceItems = spaces
        .filter(space => !linkedSpaceIds.has(space.id))
        .map(space => ({ id: space.id, label: space.name }));
    const effectiveMode = canMove ? (spaceItems.length > 0 ? mode : 'move') : 'existing';
    const adminTeams = teams.filter(team => team.role !== 'member');
    const selectedTeamId = adminTeams.some(team => team.id === teamId) ? teamId : adminTeams[0]?.id;
    const teamItems = adminTeams.map(team => ({ id: team.id, label: team.name }));

    const submit = async () => {
        if (isPending || !connection) return;

        if (effectiveMode === 'existing' && !spaceKey) {
            setFailure(() => m.desktop_connections_choose_a_space);
            return;
        }

        setIsPending(true);
        setFailure(undefined);

        const result: LinkResult =
            effectiveMode === 'move'
                ? await migrateSpaceToBackend(store, {
                      projectId,
                      projectName,
                      targetConnection: connection,
                      teamId: selectedTeamId,
                  })
                : await selectAuthorizedSpace(store, projectId, {
                      connection,
                      space: { id: spaceKey! },
                  });

        if (result.ok) {
            toast.success({ message: m.desktop_connections_now_using_v0({ v0: connectionName(connection) }) });
            modal.cancel();
            return;
        }

        setFailure(() => () => result.message);
        setIsPending(false);
    };

    const description =
        effectiveMode === 'move' && connection
            ? m.desktop_connections_move_space_description({ v0: connectionName(connection) })
            : m.desktop_connections_existing_tasks_stay_on_their_current_backend();
    const submitLabel =
        effectiveMode === 'move' && connection
            ? m.desktop_connections_move_to_v0({ v0: connectionName(connection) })
            : m.desktop_connections_use_this_backend();

    return (
        <DialogLayout
            className={styles.form}
            title={m.desktop_connections_change_backend()}
            description={description}
            onSubmit={() => void submit()}
            actions={
                <Button
                    type="submit"
                    color="contrast"
                    fullWidth
                    isPending={isPending}
                    isDisabled={!connection || (effectiveMode === 'move' && (loading || error !== undefined))}
                >
                    {submitLabel}
                </Button>
            }
        >
            {connections.length === 0 ? (
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_sign_in_or_connect_in_settings_clowdy_cloud_first()}
                </Text>
            ) : (
                <>
                    <FormField layout="vertical">
                        <FormField.Label>{m.desktop_connections_backend()}</FormField.Label>
                        <Select
                            aria-label={m.desktop_connections_backend()}
                            items={connections.map(item => ({ id: item.id, label: connectionName(item) }))}
                            selectedKey={connectionId}
                            onSelectionChange={(key: unknown) => {
                                if (typeof key !== 'string') return;

                                setConnectionId(key);
                                setSpaceKey(undefined);
                                setTeamId(undefined);
                                setFailure(undefined);
                            }}
                        >
                            {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                        </Select>
                    </FormField>
                    {canMove && spaceItems.length > 0 && (
                        <RadioGroup
                            size="sm"
                            aria-label={m.desktop_connections_change_backend()}
                            value={mode}
                            onChange={value => {
                                setMode(value as 'move' | 'existing');
                                setFailure(undefined);
                            }}
                        >
                            <Radio value="move">{m.desktop_connections_move_to_new_space()}</Radio>
                            <Radio value="existing">{m.desktop_connections_use_existing_space()}</Radio>
                        </RadioGroup>
                    )}
                    {effectiveMode === 'move' ? (
                        adminTeams.length > 1 && (
                            <FormField layout="vertical">
                                <FormField.Label>{m.desktop_connections_team()}</FormField.Label>
                                <Select
                                    aria-label={m.desktop_connections_team()}
                                    items={teamItems}
                                    selectedKey={selectedTeamId}
                                    isDisabled={loading || error !== undefined}
                                    onSelectionChange={(key: unknown) => {
                                        if (typeof key === 'string') setTeamId(key);
                                        setFailure(undefined);
                                    }}
                                >
                                    {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                                </Select>
                            </FormField>
                        )
                    ) : (
                        <FormField layout="vertical">
                            <FormField.Label>Space</FormField.Label>
                            <Select
                                aria-label={m.desktop_connections_backend_space()}
                                items={spaceItems}
                                selectedKey={spaceKey}
                                isDisabled={loading || error !== undefined}
                                placeholder={
                                    loading ? m.desktop_settings_copy_loading() : m.desktop_connections_choose_a_space()
                                }
                                onSelectionChange={(key: unknown) => {
                                    if (typeof key === 'string') setSpaceKey(key);
                                    setFailure(undefined);
                                }}
                            >
                                {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                            </Select>
                        </FormField>
                    )}
                    {error && (
                        <Text variant="sm" color="danger" role="alert">
                            {m.desktop_connections_couldn_t_read_the_backend_v0({ v0: reasonOf(error) })}
                        </Text>
                    )}
                </>
            )}
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure()}
                </Text>
            )}
        </DialogLayout>
    );
}
