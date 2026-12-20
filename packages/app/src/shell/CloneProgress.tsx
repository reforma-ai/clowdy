import { Box } from '@clowdy/components/Box';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { useSyncExternalStore } from 'react';

import type { CloneJob } from './cloneJob';

/** Under the path of a folder that is being cloned: git's phase and how far it has got. */
export function CloneProgress({ job }: { job: CloneJob }) {
    const { label, percent } = useSyncExternalStore(job.subscribe, job.getSnapshot);

    return (
        <Box direction="row" align="center" gap="xs">
            <Spinner size="xs" aria-hidden="true" />
            <Text variant="sm" color="secondary">
                {percent === undefined ? label : `${label} ${percent}%`}
            </Text>
        </Box>
    );
}
