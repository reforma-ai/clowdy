import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { AttentionCircle } from '@clowdy/icons/14';
import { useState } from 'react';

import { useRootStore } from '../../../stores';

import type { NodeNotice as Notice } from './providerView';

/**
 * The Node.js the selected environment lacks for the clients Clowdy installs with npm, as one notice with one action for the whole environment: Install Node.js puts a private copy
 * from nodejs.org into the daemon's data folder (`agents.installNode`), and the person's own Node.js stays first wherever it works. The same plate shows the install while it runs,
 * what it installed, and why it failed.
 */
export function NodeNotice({ notice }: { notice: Notice }) {
    const root = useRootStore();
    const [pending, setPending] = useState(false);
    const running = notice.job?.state === 'running';

    const install = async () => {
        setPending(true);

        const result = await root.command({ type: 'agents.installNode' });

        if (!result.ok) toast.error({ message: result.error.message });

        await root.refreshAgents();
        setPending(false);
    };

    return (
        <>
            {notice.text && (
                <Alert color="secondary" role="note">
                    <AlertDescription>{notice.text}</AlertDescription>
                    {notice.canInstall && (
                        <AlertAction>
                            <Button
                                size="sm"
                                variant="filled"
                                color="primary"
                                isPending={pending}
                                onPress={() => void install()}
                                tooltip="Downloads Node.js from nodejs.org into Clowdy's data folder and changes nothing else on the system"
                            >
                                Install Node.js
                            </Button>
                        </AlertAction>
                    )}
                </Alert>
            )}
            {running && (
                <Text variant="xs" color="secondary" role="status">
                    <Spinner size="xs" /> {notice.job?.message ?? 'Installing Node.js'}
                </Text>
            )}
            {notice.job?.state === 'done' && notice.job.message && (
                <Text variant="xs" color="secondary" role="status">
                    {notice.job.message}
                </Text>
            )}
            {notice.job?.state === 'failed' && (
                <Alert color="danger">
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>{notice.job.message}</AlertDescription>
                </Alert>
            )}
        </>
    );
}
