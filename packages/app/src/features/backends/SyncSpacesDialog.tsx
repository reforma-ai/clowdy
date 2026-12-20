import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Folder } from '@clowdy/icons/14';
import { type Project } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { ProjectIcon } from '../../shared/ProjectIcon';
import { useOptionalRootStore } from '../../stores';
import styles from './Backends.module.css';
import { migrateSpaceToBackend } from './backendActions';
import { connectionName } from './backendsView';

import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

/** Opens the multi-select dialog for migrating local Spaces (including Personal) to Cloud/remote. */
export function openSyncSpacesDialog(props: {
    store: Backends;
    targetConnection: BackendConnection;
    spaces: readonly Project[];
}): void {
    const targetName = connectionName(props.targetConnection);
    openFormDialog({
        width: 460,
        ariaLabel: m.desktop_connections_sync_spaces_title({ v0: targetName }),
        component: <SyncSpacesForm {...props} targetName={targetName} />,
    });
}

const SyncSpacesForm = observer(function SyncSpacesForm({
    store,
    targetConnection,
    spaces,
    targetName,
}: {
    store: Backends;
    targetConnection: BackendConnection;
    spaces: readonly Project[];
    targetName: string;
}) {
    const { modal } = useModalContext();
    const root = useOptionalRootStore();
    const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(spaces.map(space => space.id)));
    const [syncing, setSyncing] = useState(false);
    const [activeId, setActiveId] = useState<string>();
    const [syncedIds, setSyncedIds] = useState<ReadonlySet<string>>(() => new Set());
    const [failure, setFailure] = useState('');

    useEffect(() => {
        modal.setDismissable(!syncing);
        return () => modal.setDismissable(true);
    }, [modal, syncing]);

    const toggle = (spaceId: string, checked: boolean) => {
        setFailure('');
        setSelected(current => {
            const next = new Set(current);
            if (checked) next.add(spaceId);
            else next.delete(spaceId);
            return next;
        });
    };

    const remaining = spaces.filter(space => selected.has(space.id) && !syncedIds.has(space.id));
    const adminTeams = (store.directories.get(targetConnection.id)?.teams ?? []).filter(team => team.role !== 'member');
    const showTeamSelect = adminTeams.length >= 2 && remaining.some(space => !space.personal);
    const [teamId, setTeamId] = useState(
        () => adminTeams.find(team => team.name === 'Personal')?.id ?? adminTeams[0]?.id ?? ''
    );
    const effectiveTeamId = adminTeams.some(t => t.id === teamId)
        ? teamId
        : (adminTeams.find(t => t.name === 'Personal')?.id ?? adminTeams[0]?.id);

    const submit = async () => {
        if (syncing || remaining.length === 0) return;
        setSyncing(true);
        setFailure('');
        let migratedCount = 0;

        try {
            for (const space of remaining) {
                setActiveId(space.id);
                const result = await migrateSpaceToBackend(store, {
                    projectId: space.id,
                    projectName: space.name,
                    targetConnection,
                    ...(!space.personal && showTeamSelect && effectiveTeamId ? { teamId: effectiveTeamId } : {}),
                });
                if (!result.ok) {
                    setFailure(`${space.name}: ${result.message}`);
                    setActiveId(undefined);
                    setSyncing(false);
                    return;
                }
                migratedCount++;
                setSyncedIds(current => new Set(current).add(space.id));
            }
            toast.success({
                message:
                    migratedCount === 1
                        ? m.desktop_connections_space_synced_to_v0({ v0: targetName })
                        : m.desktop_connections_spaces_synced({ v0: targetName }),
            });
            modal.cancel();
        } catch (error) {
            setFailure(error instanceof Error ? error.message : String(error));
            setActiveId(undefined);
            setSyncing(false);
        }
    };

    return (
        <DialogLayout
            title={m.desktop_connections_sync_spaces_title({ v0: targetName })}
            description={m.desktop_connections_sync_spaces_desc({ v0: targetName })}
            onSubmit={() => void submit()}
            actions={
                <>
                    <Button type="button" variant="ghost" isDisabled={syncing} onPress={() => modal.cancel()}>
                        {m.common_cancel()}
                    </Button>
                    <Button type="submit" color="contrast" isPending={syncing} isDisabled={remaining.length === 0}>
                        {m.desktop_connections_sync_spaces_action({ count: remaining.length })}
                    </Button>
                </>
            }
        >
            <SettingsLayout.Card as="ul" divided className={styles.syncSpacesList}>
                {spaces.map(space => {
                    const checked = selected.has(space.id);
                    const done = syncedIds.has(space.id);
                    const running = activeId === space.id;
                    return (
                        <li key={space.id} className={styles.syncSpaceRow}>
                            <Checkbox
                                size="sm"
                                isSelected={checked}
                                isDisabled={syncing || done}
                                aria-label={space.name}
                                onChange={next => toggle(space.id, next)}
                            />
                            <span className={styles.syncSpaceIcon} aria-hidden="true">
                                {root ? <ProjectIcon project={space} size={18} /> : <Folder />}
                            </span>
                            <Text variant="sm" weight="medium" truncate className={styles.syncSpaceName}>
                                {space.name}
                            </Text>
                            {running && <Spinner size="xxs" aria-hidden="true" />}
                        </li>
                    );
                })}
            </SettingsLayout.Card>
            {showTeamSelect && effectiveTeamId && (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Organization"
                        description="Choose where synced Spaces will live"
                        controlWidth="12rem"
                    >
                        <Select
                            aria-label="Organization"
                            size="sm"
                            items={adminTeams}
                            selectedKey={effectiveTeamId}
                            isDisabled={syncing}
                            onSelectionChange={(key: unknown) => {
                                if (typeof key === 'string') setTeamId(key);
                            }}
                        >
                            {team => (
                                <ListBoxItem id={team.id}>
                                    {team.name === 'Personal' ? m.desktop_connections_personal_team() : team.name}
                                </ListBoxItem>
                            )}
                        </Select>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            )}
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
});
