import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { useState } from 'react';

import { useRootStore } from '../../../stores';

/** Models are checked on request: some agents create a session while listing them. */
export function Capabilities({ agentId }: { agentId: string }) {
    const list = useRootStore().models.of(agentId);
    const [checking, setChecking] = useState(false);
    const check = async () => {
        setChecking(true);
        await list.reload(true);
        setChecking(false);
    };
    const result = list.models;
    const modelDescription =
        list.status === 'failed'
            ? 'Could not check models'
            : result?.state === 'ok'
              ? `${result.models.length} ${result.models.length === 1 ? 'model' : 'models'} available`
              : (result?.detail ?? 'Check which models the agent offers');
    const details = [
        modelDescription,
        ...(result?.capabilities?.images ? ['Images'] : []),
        ...(result?.capabilities?.loadSession ? ['Load sessions'] : []),
    ];

    return (
        <SettingsLayout.Row title="Capabilities" description={details.join(', ')} inset={false}>
            <Button
                variant="bordered"
                size="sm"
                isPending={checking || list.status === 'loading'}
                onPress={() => void check()}
            >
                {result ? 'Check again' : 'Check'}
            </Button>
            {list.status === 'failed' && (
                <Text variant="xs" color="danger" role="alert">
                    {list.error}
                </Text>
            )}
        </SettingsLayout.Row>
    );
}
