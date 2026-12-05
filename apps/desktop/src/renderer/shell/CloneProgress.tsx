import { Text } from '@clowdy/components/Text';
import { useSyncExternalStore } from 'react';

import type { CloneJob } from './cloneJob';

/** Under the path of a folder that is being cloned: git's phase and how far it has got. */
export function CloneProgress({ job }: { job: CloneJob }) {
    const { label, percent } = useSyncExternalStore(job.subscribe, job.getSnapshot);

    return (
        <Text variant="sm" color="secondary">
            {percent === undefined ? label : `${label} ${percent}%`}
        </Text>
    );
}
