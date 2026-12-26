import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { isConnected } from '../features/backends/backendsView';
import { messageOf } from '../features/chats/composerDrafts';
import { useRootStore } from '../stores';
import { hasDeviceDraftContent } from '../stores/NewChatDrafts';
import { browserStorage, readStored, writeStored } from '../stores/storage';
import styles from './FirstSpaceOffer.module.css';
import { openAddProject } from './projectDialogs';

import type { BackendSpace } from '@clowdy/protocol';

/** An optional invitation beside Personal, without taking over its workspace or opening a dialog. */
export const FirstSpaceOffer = observer(function FirstSpaceOffer() {
    const root = useRootStore();
    const backends = root.backends;
    const connection = backends?.activeRemote;
    const account =
        connection?.backendId && connection.user && isConnected(connection)
            ? JSON.stringify([connection.backendId, connection.user.id])
            : undefined;
    const key = `clowdy:first-space-dismissed:${account}`;
    const [dismissed, setDismissed] = useState<string>();
    const [eligibleAccount, setEligibleAccount] = useState<string>();
    const isDismissed = dismissed === account || readStored(browserStorage(), key) === true;
    const onlyPersonal =
        root.navigationProjects.length > 0 && root.navigationProjects.every(project => project.personal);
    const ready = Boolean(window.desktop) && !root.cloudOnly && root.phase === 'ready' && onlyPersonal;
    const connectionId = connection?.id;

    useEffect(() => {
        setEligibleAccount(undefined);
        if (!ready || !account || !backends || !connectionId || isDismissed) return;
        let current = true;
        let read = 0;
        // RootStore deliberately keeps cached Spaces after failures. Confirm eligibility with a successful live read.
        const refresh = () => {
            setEligibleAccount(undefined);
            const request = ++read;
            void backends.request<BackendSpace[]>(connectionId, 'GET', '/v1/spaces').then(
                spaces => {
                    if (current && request === read)
                        setEligibleAccount(
                            Array.isArray(spaces) && spaces.length === 1 && spaces[0]?.personal ? account : undefined
                        );
                },
                () => current && request === read && setEligibleAccount(undefined)
            );
        };
        refresh();
        window.addEventListener('focus', refresh);
        return () => {
            current = false;
            window.removeEventListener('focus', refresh);
        };
    }, [ready, account, backends, connectionId, isDismissed]);

    const project = root.selectedProject;
    const ui = project && root.projectUi(project.id);
    const hasWork =
        project &&
        (project.chats.size > 0 ||
            ui?.newChatDrafts.drafts.some(
                draft => messageOf(draft.doc) || hasDeviceDraftContent(draft) || draft.operation
            ));
    if (
        !ready ||
        !account ||
        eligibleAccount !== account ||
        isDismissed ||
        !project?.project.personal ||
        project.status !== 'ready' ||
        hasWork
    )
        return null;

    return (
        <Card className={styles.offer} padding="md" gap="sm" data-testid="first-space-offer">
            <Text variant="heading-4">{m.desktop_first_space_title()}</Text>
            <Text color="secondary">{m.desktop_first_space_description()}</Text>
            <Box direction="row" gap="sm" wrap>
                <Button color="primary" data-testid="first-space-create" onPress={() => openAddProject(root)}>
                    {m.desktop_first_space_create()}
                </Button>
                <Button
                    variant="ghost"
                    data-testid="first-space-dismiss"
                    onPress={() => {
                        writeStored(browserStorage(), key, true);
                        setDismissed(account);
                    }}
                >
                    {m.desktop_first_space_dismiss()}
                </Button>
            </Box>
        </Card>
    );
});
