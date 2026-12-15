import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Folder } from '@clowdy/icons/14';
import { mainFolder, type Project } from '@clowdy/protocol';
import { useState } from 'react';

import { PathText } from '../../shared/PathText';
import { ProjectIcon } from '../../shared/ProjectIcon';
import { useOptionalRootStore } from '../../stores';
import styles from './Backends.module.css';
import { migrateSpaceToBackend } from './backendActions';
import { connectionName } from './backendsView';

import type { BackendConnection } from '../../../shared/backends';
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

function SyncSpacesForm({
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
                        {`${m.desktop_connections_sync_spaces_action()} (${remaining.length})`}
                    </Button>
                </>
            }
        >
            <SettingsLayout.Card as="ul" divided className={styles.syncSpacesList}>
                {spaces.map(space => {
                    const checked = selected.has(space.id);
                    const done = syncedIds.has(space.id);
                    const running = activeId === space.id;
                    const folderPath = mainFolder(space).path;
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
                            <div className={styles.syncSpaceInfo}>
                                <Text variant="sm" weight="medium" truncate>
                                    {space.name}
                                </Text>
                                <PathText path={folderPath} variant="xs" color="secondary" />
                            </div>
                            {running && <Spinner size="xxs" aria-hidden="true" />}
                        </li>
                    );
                })}
            </SettingsLayout.Card>
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}
