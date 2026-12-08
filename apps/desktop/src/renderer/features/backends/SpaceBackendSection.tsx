import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { useEffect, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { useThisComputerOnly } from './backendActions';
import { backends } from './backendsStore';
import { connectionName } from './backendsView';
import { openSpaceBackendDialog } from './SpaceBackendDialog';

import type { BackendSpace } from '@clowdy/protocol';

/**
 * Whether a Space can be pointed at a backend from here. Off until the task board is routed to the backend: a linked Space's local
 * board refuses writes, so a new link would leave the Space without a working board. The next slice turns it on. A link that exists is
 * still shown, and can be removed.
 */
export const SPACE_BACKEND_LINKING_ENABLED = false;

export const THIS_COMPUTER_ONLY = 'This computer only';

/** The name of the backend Space a link points at, once the backend answers; the id until then. */
function useSpaceName(connectionId: string | undefined, spaceId: string | undefined): string | undefined {
    const [name, setName] = useState<string>();

    useEffect(() => {
        setName(undefined);

        if (!connectionId || !spaceId) return;

        let current = true;

        backends.request<BackendSpace>(connectionId, 'GET', `/v1/spaces/${encodeURIComponent(spaceId)}`).then(
            space => current && setName(space.name),
            () => undefined
        );

        return () => {
            current = false;
        };
    }, [connectionId, spaceId]);

    return name;
}

/**
 * Where a Space's tasks live: on this computer only, or on a Space of a collaboration backend. Changing it leaves the data where it
 * was (nothing is moved or deleted), and the section says so. Nothing in a window without the backends bridge.
 */
export function SpaceBackendSection({ projectId, projectName }: { projectId: string; projectName: string }) {
    const link = backends.linkOf(projectId);
    const connection = link && backends.connectionOfBackend(link.backendId);
    const spaceName = useSpaceName(connection?.id, link?.spaceId);
    const [working, setWorking] = useState(false);

    if (!backends.available) return null;

    const description = !link
        ? THIS_COMPUTER_ONLY
        : connection
          ? `${connectionName(connection)}, ${spaceName ?? link.spaceId}`
          : 'A backend that is not connected now';

    const release = () =>
        openConfirmModal({
            title: 'Use this computer only?',
            message:
                'Tasks of this Space go back to this computer. The tasks on the backend stay there, and nothing is moved or deleted.',
            confirmLabel: 'Use this computer only',
            errorIn: 'dialog',
            onConfirm: async () => {
                setWorking(true);

                try {
                    await useThisComputerOnly(backends, projectId);
                } catch (error) {
                    throw new Error(reasonOf(error));
                } finally {
                    setWorking(false);
                }
            },
        });

    return (
        <SettingsLayout.Section
            title="Backend"
            description="Tasks of a linked Space live on its backend. Leaving a backend leaves its data there: nothing is moved or deleted."
        >
            <SettingsLayout.Card>
                <SettingsLayout.Row title="Tasks live on" description={description}>
                    <div className={styles.actions}>
                        {SPACE_BACKEND_LINKING_ENABLED && (
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                isDisabled={working}
                                onPress={() => openSpaceBackendDialog({ store: backends, projectId, projectName })}
                            >
                                Change backend
                            </Button>
                        )}
                        {link && (
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                isDisabled={working}
                                onPress={release}
                            >
                                Use this computer only
                            </Button>
                        )}
                    </div>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}
