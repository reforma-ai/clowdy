import { Box } from '@clowdy/components/Box';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { useSyncExternalStore } from 'react';

import type { ReactNode } from 'react';
import type { CloneJob } from './cloneJob';

/** Under the name of a folder: what goes on with it now. */
export function ProgressLine({ role, children }: { role?: 'status'; children: ReactNode }) {
    return (
        <Box direction="row" align="center" gap="xs">
            <Spinner size="xxs" aria-hidden="true" />
            <Text role={role} variant="sm" color="secondary">
                {children}
            </Text>
        </Box>
    );
}

/** Under the path of a folder that is being cloned: git's phase and how far it has got. */
export function CloneProgress({ job }: { job: CloneJob }) {
    const { label, percent } = useSyncExternalStore(job.subscribe, job.getSnapshot);

    return <ProgressLine>{percent === undefined ? label : `${label} ${percent}%`}</ProgressLine>;
}
